import type { MaterialOp } from "./material-ops.ts"
import { randomUUID } from "node:crypto"
import { open, readFile, realpath, rename, unlink } from "node:fs/promises"
import path from "node:path"

import type { ZstdDecoder } from "./rscc.ts"
import type { ZstdEncoder } from "./rscc-writer.ts"
import { readGodotShaderFile, readStoredMaterial } from "./file-reader.ts"
import { prepareMaterialWrite, resourceHash } from "./material-params.ts"
import { prepareShaderWrite } from "./shader-rewrite.ts"
import { GodotReaderError } from "./errors.ts"
import { shaderHash, unifiedDiff } from "./source-info.ts"
import { applyShaderPatch, parsePatchOps, type ShaderPatchOp } from "./patch.ts"
import {
  createShaderValidator,
  resourceValidatorOptions,
  type ShaderValidationResult,
  type ShaderValidator,
} from "./validator.ts"

export interface ShaderWriteValidation {
  pre_write_shader: boolean
  resource_read_back: true
  shader_code_match: true
  semantic_diff: true
  post_write_shader: boolean
}

export interface ShaderFileWriteResult {
  param_changes?: unknown[]
  before_resource_hash?: string
  after_resource_hash?: string
  resource_type: string
  written_path: string
  source: "embedded" | "external" | "standalone" | "unassigned"
  shared_shader?: true
  resource_path?: string
  validation: ShaderWriteValidation
  before: { shader_length: number; shader_hash: string }
  after: { shader_length: number; shader_hash: string }
  expected_diff: string
  dry_run: boolean
}

export interface ShaderFileWriteOptions {
  zstdDecoder?: ZstdDecoder
  zstdEncoder?: ZstdEncoder
  shaderValidator?: ShaderValidator
  projectRoot?: string
  shaderPath?: string
  expectedResourceHash?: string
  expectedHash?: string
  expectedTarget?: string
  dryRun?: boolean
  godotVersion?: string
  renderer?: string
}

export interface SafeReplaceOptions {
  platform?: NodeJS.Platform
  renameFile?: typeof rename
  unlinkFile?: typeof unlink
  backupPath?: string
}

export async function writeGodotShaderFile(
  targetPath: string,
  shaderCode: string,
  options: ShaderFileWriteOptions = {},
): Promise<ShaderFileWriteResult> {
  return writeShaderFile(targetPath, shaderCode, options)
}

export async function patchGodotShaderFile(
  targetPath: string,
  ops: ShaderPatchOp[],
  options: ShaderFileWriteOptions = {},
): Promise<ShaderFileWriteResult> {
  const parsed = parsePatchOps(ops)
  const params = parsed.filter((op): op is MaterialOp => !("find" in op || "delete_lines" in op))
  const codeOps = parsed.filter(op => "find" in op || "delete_lines" in op)
  return writeShaderFile(targetPath, original => codeOps.length ? applyShaderPatch(original, codeOps) : original, options, params)
}

// A ShaderMaterial can legally have an empty Shader slot.
export async function locateForWrite(file: string, options: ShaderFileWriteOptions, materialEdit: boolean) {
  try { return await readGodotShaderFile(file, options) }
  catch (error) {
    if (!materialEdit || !(error instanceof GodotReaderError) || error.code !== "SHADER_NOT_FOUND") throw error
    const stored = await readStoredMaterial(file, options.zstdDecoder)
    const slot = stored.params.materials.at(-1)?.material_properties.find(p => p.name === "shader")
    if (slot && slot.type !== "nil" && (slot.value as any)?.kind !== "empty") throw error
    return { ...stored, shader: { source: "unassigned" as const, path: file, code: "", hash: shaderHash(""), resource_path: undefined } }
  }
}

async function writeShaderFile(
  targetPath: string,
  replacement: string | ((original: string) => string),
  options: ShaderFileWriteOptions,
  paramOps: MaterialOp[] = [],
): Promise<ShaderFileWriteResult> {
  const inputPath = await realpath(targetPath)
  const inputBytes = await readFile(inputPath)
  const located = await locateForWrite(inputPath, options, paramOps.length > 0)
  const profile = resourceValidatorOptions(located.resource, options)
  const shaderValidator = options.shaderValidator ?? createShaderValidator(profile)
  if (options.expectedResourceHash !== undefined && options.expectedResourceHash !== resourceHash(inputBytes)) {
    throw new GodotReaderError("RESOURCE_HASH_MISMATCH", "Material differs from the expected file hash")
  }
  const hasParams = paramOps.length > 0
  if (options.expectedHash !== undefined && options.expectedHash !== located.shader.hash) {
    throw new GodotReaderError("SHADER_HASH_MISMATCH", "Shader differs from the expected source hash", {
      details: { expected: options.expectedHash, actual: located.shader.hash },
    })
  }
  const shaderCode = typeof replacement === "string" ? replacement : replacement(located.shader.code)
  const codeChanges = shaderCode !== located.shader.code
  if (hasParams && located.shader.source === "external" && codeChanges) {
    throw new GodotReaderError("INVALID_PATCH", "Cannot atomically patch material params and a shared external Shader in one operation")
  }
  targetPath = hasParams ? inputPath : located.shader.path
  if (options.expectedTarget !== undefined && path.resolve(targetPath) !== path.resolve(options.expectedTarget)) {
    throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Shader target changed after plan resolution")
  }
  const originalBytes = await readFile(targetPath)
  // Refuse to proceed if either input changed during resolution.
  if (!bytesEqual(inputBytes, await readFile(inputPath))) {
    throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Input changed during Shader resolution")
  }
  if (codeChanges && located.shader.source === "unassigned") throw new GodotReaderError("INVALID_PATCH", "Cannot patch source without a bound Shader")
  if (located.shader.source !== "unassigned") await requireValidShader(shaderCode, shaderValidator, "pre_write")
  const rewritten = hasParams
    ? prepareMaterialWrite(originalBytes, located.shader.code, shaderCode, paramOps, options)
    : prepareShaderWrite(originalBytes, targetPath, shaderCode, options)
  if (rewritten.beforeCode !== located.shader.code) {
    throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Shader source changed during resolution")
  }
  const mayRebindShader = paramOps.some(op => ("setResourceRef" in op && op.setResourceRef.slot === "property" && op.setResourceRef.name === "shader") ||
    ("replaceDependency" in op && op.replaceDependency.from === located.shader.resource_path))
  if (mayRebindShader && (codeChanges || options.shaderPath)) throw new GodotReaderError("INVALID_PATCH", "Shader rebinding requires the stored reference and a separate source edit")

  const tempPath = siblingPath(targetPath, "opencode-tmp")
  let tempExists = false
  try {
    try {
      const handle = await open(tempPath, "wx", 0o600)
      tempExists = true
      try {
        await handle.writeFile(rewritten.bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch (cause) {
      throw new GodotReaderError("TEMP_WRITE_FAILED", "Could not write the validated sibling temporary file", {
        cause,
      })
    }

    let verifiedCode: string
    try {
      const tempBytes = await readFile(tempPath)
      verifiedCode = rewritten.verify(tempBytes)
    } catch (cause) {
      if (cause instanceof GodotReaderError && ["SHADER_VERIFY_FAILED", "UNEXPECTED_RESOURCE_CHANGE"].includes(cause.code)) throw cause
      throw new GodotReaderError("READ_BACK_FAILED", "Sibling temporary file could not be verified", { cause })
    }
    const rebound = mayRebindShader ? await locateForWrite(tempPath, options, true) : undefined
    if (rebound) verifiedCode = rebound.shader.code
    if (verifiedCode) await requireValidShader(verifiedCode, shaderValidator, "post_write")

    if (rebound?.shader.source === "external" && (await readGodotShaderFile(tempPath, options)).shader.hash !== rebound.shader.hash) throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "New Shader changed during validation")
    const currentLocation = await locateForWrite(inputPath, options, hasParams)
    if (currentLocation.shader.hash !== located.shader.hash || (hasParams ? inputPath : currentLocation.shader.path) !== targetPath || !bytesEqual(inputBytes, await readFile(inputPath))) {
      throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Input or Shader reference changed while preparing the write")
    }
    const currentBytes = await readFile(targetPath)
    if (!bytesEqual(originalBytes, currentBytes)) {
      throw new GodotReaderError(
        "UNEXPECTED_RESOURCE_CHANGE",
        "The original material changed while the replacement was being prepared",
      )
    }

    if (!options.dryRun) {
      await replaceFileSafely(tempPath, targetPath)
      tempExists = false
    }
    return {
      ...(hasParams ? { param_changes: (rewritten as ReturnType<typeof prepareMaterialWrite>).paramChanges,
        before_resource_hash: resourceHash(originalBytes), after_resource_hash: resourceHash(rewritten.bytes) } : {}),
      resource_type: rewritten.resourceType,
      written_path: targetPath,
      source: rebound?.shader.source ?? located.shader.source,
      ...(!hasParams && located.shader.source === "external" ? { shared_shader: true as const, resource_path: located.shader.resource_path } : {}),
      validation: {
        pre_write_shader: !!shaderCode,
        resource_read_back: true,
        shader_code_match: true,
        semantic_diff: true,
        post_write_shader: !!verifiedCode,
      },
      before: { shader_length: rewritten.beforeCode.length, shader_hash: shaderHash(rewritten.beforeCode) },
      after: { shader_length: verifiedCode.length, shader_hash: shaderHash(verifiedCode) },
      expected_diff: unifiedDiff(rewritten.beforeCode, verifiedCode, targetPath),
      dry_run: options.dryRun ?? false,
    }
  } finally {
    if (tempExists) {
      await unlink(tempPath).catch(() => undefined)
    }
  }
}

async function requireValidShader(
  shaderCode: string,
  validator: ShaderValidator,
  phase: "pre_write" | "post_write",
): Promise<void> {
  let result: ShaderValidationResult
  try {
    result = await validator(shaderCode)
  } catch (error) {
    if (error instanceof GodotReaderError && isValidatorError(error.code)) {
      throw new GodotReaderError(error.code, error.message, {
        line: error.line,
        offset: error.offset,
        details: { ...error.details, phase },
        cause: error,
      })
    }
    throw new GodotReaderError("SHADER_VALIDATOR_FAILED", `Godot shader validator failed during ${phase}`, {
      details: { phase },
      cause: error,
    })
  }

  if (!result.valid) {
    throw new GodotReaderError("SHADER_VALIDATION_FAILED", result.error.message, {
      line: result.error.line,
      details: {
        phase,
        godot_version: result.godot_version,
        renderer: result.renderer,
        ...(result.shader_type === undefined ? {} : { shader_type: result.shader_type }),
      },
    })
  }
}

function isValidatorError(code: GodotReaderError["code"]): boolean {
  return code === "SHADER_VALIDATOR_UNAVAILABLE" ||
    code === "SHADER_VALIDATOR_FAILED" ||
    code === "SHADER_VALIDATOR_TIMEOUT" ||
    code === "INVALID_VALIDATOR_RESPONSE"
}

export async function replaceFileSafely(
  tempPath: string,
  targetPath: string,
  options: SafeReplaceOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const renameFile = options.renameFile ?? rename
  const unlinkFile = options.unlinkFile ?? unlink
  if (platform !== "win32") {
    try {
      await renameFile(tempPath, targetPath)
      return
    } catch (cause) {
      throw new GodotReaderError("ATOMIC_REPLACE_FAILED", "Atomic replacement of the original material failed", {
        cause,
      })
    }
  }

  const backupPath = options.backupPath ?? siblingPath(targetPath, "opencode-replace-backup")
  try {
    await renameFile(targetPath, backupPath)
  } catch (cause) {
    throw new GodotReaderError("ATOMIC_REPLACE_FAILED", "Could not stage the original material for Windows replacement", {
      cause,
    })
  }

  try {
    await renameFile(tempPath, targetPath)
  } catch (cause) {
    try {
      await renameFile(backupPath, targetPath)
    } catch (restoreCause) {
      throw new GodotReaderError(
        "ATOMIC_REPLACE_FAILED",
        "Replacement failed and the original material could not be restored to its original path",
        {
          details: { recoverable_backup_path: backupPath },
          cause: new AggregateError([cause, restoreCause], "Windows replacement and restoration both failed"),
        },
      )
    }
    throw new GodotReaderError("ATOMIC_REPLACE_FAILED", "Windows replacement failed; the original was restored", {
      cause,
    })
  }

  await unlinkFile(backupPath).catch(() => undefined)
}

function siblingPath(targetPath: string, label: string): string {
  return path.join(path.dirname(targetPath), `${path.basename(targetPath)}.${label}-${randomUUID()}`)
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index])
}
