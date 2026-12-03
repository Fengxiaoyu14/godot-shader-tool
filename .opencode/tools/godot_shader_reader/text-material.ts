import { isDeepStrictEqual } from "node:util"
import { decodeShaderUtf8, inspectTextResource, type TextResourceInspection } from "./text-shader.ts"
import { parseTextVariant, encodeTextVariant, type TextVariantContext } from "./text-variant.ts"
import { materialParams } from "./material-params.ts"
import { GodotReaderError } from "./errors.ts"
import type { BinaryResourceModel } from "./resource.ts"
import { applyMaterialOps, type MaterialOp } from "./material-ops.ts"
import type { PreparedShaderWrite } from "./shader-rewrite.ts"

function textModel(inspection: TextResourceInspection) {
  const major = inspection.formatVersion >= 3 ? 4 : 3
  const internals = inspection.sections.filter(s => s.name !== "ext_resource")
  const externals = inspection.sections.filter(s => s.name === "ext_resource")
  for (const entries of [externals, internals.filter(s => s.name === "sub_resource")]) {
    const ids = entries.map(s => s.attributes.get("id")?.value)
    if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new GodotReaderError("INVALID_TEXT_RESOURCE", "Resource IDs must be present and unique within each table")
  }
  const externalResources = externals.map(s => ({ ...(s.attributes.has("uid") ? { uid: s.attributes.get("uid")!.value } : {}), type: s.attributes.get("type")?.value ?? "", path: s.attributes.get("path")?.value ?? "" }))
  const context: TextVariantContext = {
    externalResources,
    externalIds: new Map(externals.map((s, i) => [s.attributes.get("id")?.value ?? "", i])),
    internalIds: new Map(internals.map((s, i) => [s.attributes.get("id")?.value ?? "", major === 4 ? i : Number(s.attributes.get("id")?.value ?? 0)])),
  }
  const model: BinaryResourceModel = {
    bytes: new Uint8Array(), resourceHeaderOffset: 0, bigEndian: false, useReal64: false,
    versionMajor: major, versionMinor: 0, formatVersion: 0, type: inspection.type,
    importMetadataOffset: 0, reservedFields: [major === 4 ? 1 : 0, ...Array(13).fill(0)], stringTable: [],
    externalResources, footerOffset: 0,
    internalResources: internals.map((s, i) => ({ path: s.name === "resource" ? "root" : `local://${s.attributes.get("id")?.value ?? i}`, offset: 0 })),
    parsedInternalResources: [],
  }
  model.parsedInternalResources = internals.map((s, i) => {
    const type = s.name === "resource" ? inspection.type : s.attributes.get("type")?.value ?? ""
    return { index: i, path: model.internalResources[i]!.path, offset: 0, type,
      properties: [...s.properties]
        .map(([name, p]) => ({ name, offset: p.start, value: parseTextVariant(p.raw, context) })) }
  })
  return { model, internals, major }
}

export function textMaterialParams(text: string, inspection: TextResourceInspection, rootCode?: string) {
  return materialParams(textModel(inspection).model, rootCode)
}

/** Change only asserted value spans; all comments and unrelated text stay exact. */
export function prepareTextMaterialWrite(original: Uint8Array, beforeCode: string, code: string, ops: MaterialOp[]): PreparedShaderWrite & { paramChanges: unknown[] } {
  const text = decodeShaderUtf8(original, true)
  const inspected = inspectTextResource(text, beforeCode === "")
  if (inspected.type !== "ShaderMaterial") throw new GodotReaderError("NOT_SHADER_MATERIAL", "setParam requires a ShaderMaterial")
  const { model, internals, major } = textModel(inspected)
  const edits = new Map<number, { start: number; end: number; text: string }>()
  // Keep dependency objects shared with the snapshot. A table-only path edit
  // must not rewrite Variants (possibly nested) that already refer to its ID.
  const previousProperties = model.parsedInternalResources.map(r => r.properties.map(p => ({ ...p })))
  const previousPaths = model.externalResources.map(e => e.path)
  const changes = applyMaterialOps(model, ops, true)
  const nl = text.includes("\r\n") ? "\r\n" : "\n"
  const externals = inspected.sections.filter(s => s.name === "ext_resource")
  const ids = externals.map(s => s.attributes.get("id")!.value)
  const encodeId = (id: string) => major === 4 ? JSON.stringify(id) : id
  const insert = (at: number, data: string) => {
    const previous = edits.get(at)
    edits.set(at, { start: at, end: at, text: (previous?.text ?? "") + data })
  }
  let candidate = 1
  for (const [i, e] of model.externalResources.entries()) {
    const section = externals[i]
    if (!section) {
      while (ids.includes(String(candidate))) candidate++
      const id = String(candidate++)
      ids.push(id)
      insert(internals[0]!.tagStart, `[ext_resource type=${JSON.stringify(e.type)} path=${JSON.stringify(e.path)} id=${encodeId(id)}]${nl}`)
    } else if (e.path !== previousPaths[i]) {
      const token = section.attributes.get("path")!
      edits.set(token.offset, {start: token.offset, end: token.end!, text: JSON.stringify(e.path)})
      const uid = section.attributes.get("uid")
      if (uid && !e.uid) {
        const start = text.slice(section.tagStart, uid.offset).search(/\s+uid\s*=\s*$/) + section.tagStart
        if (start < section.tagStart) throw new GodotReaderError("INVALID_TEXT_RESOURCE", "Cannot locate UID attribute")
        edits.set(start, {start, end: uid.end!, text: ""})
      }
    }
  }
  const steps = inspected.header?.attributes.get("load_steps")
  if (steps && ids.length !== externals.length) edits.set(steps.offset, {start: steps.offset, end: steps.offset + steps.value.length, text: String(internals.length + ids.length)})
  for (const r of model.parsedInternalResources.filter(r => r.type === "ShaderMaterial")) {
    const section = internals[r.index]!
    const previous = previousProperties[r.index]!
    for (const old of previous.filter(p => !r.properties.some(v => v.name === p.name))) {
      const span = section.properties.get(old.name)!
      edits.set(span.keyStart, {start: span.keyStart, end: span.end, text: ""})
    }
    for (const p of r.properties) {
      const old = previous.find(v => v.name === p.name)
      if (old && isDeepStrictEqual(old.value, p.value)) continue
      const ref = p.value.value as any
      let literal: string
      if (p.value.type === "object" && ref.kind === "external_resource_index") literal = "ExtResource(" + encodeId(ids[ref.index]!) + ")"
      else if (p.value.type === "object" && ref.kind === "internal_resource") literal = "SubResource(" + encodeId(major === 4 ? internals[ref.index]!.attributes.get("id")!.value : String(ref.index)) + ")"
      else literal = encodeTextVariant(p.value, major)
      const span = section.properties.get(p.name)
      if (span) edits.set(span.start, {start: span.start, end: span.end, text: literal})
      else insert(section.tagEnd, nl + p.name + " = " + literal)
    }
  }
  if (code !== beforeCode) {
    if (inspected.externalPath || inspected.start === undefined || inspected.end === undefined) throw new GodotReaderError("INVALID_PATCH", "Cannot edit an external Shader and material parameters in one transaction")
    edits.set(inspected.start, { start: inspected.start, end: inspected.end, text: JSON.stringify(code) })
  }
  let output = text
  for (const edit of [...edits.values()].sort((a, b) => b.start - a.start)) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end)
  const bytes = new TextEncoder().encode(output)
  const verify = (actual: Uint8Array) => {
    if (actual.length !== bytes.length || actual.some((byte, i) => byte !== bytes[i])) throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Text outside the requested code and parameter values changed")
    const written = inspectTextResource(decodeShaderUtf8(actual, true), true)
    if (code !== beforeCode && inspectTextResource(output).code !== code) throw new GodotReaderError("SHADER_VERIFY_FAILED", "Read-back Shader.code does not match")
    // Parsing the actual value text also proves the requested Variant types survived.
    const after = textModel(written).model
    for (const r of model.parsedInternalResources.filter(r => r.type === "ShaderMaterial")) {
      if (r.properties.length !== after.parsedInternalResources[r.index]!.properties.length || !isDeepStrictEqual(model.externalResources, after.externalResources)) throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Resource dependencies or properties changed during serialization")
      for (const p of r.properties) {
        const other = after.parsedInternalResources[r.index]!.properties.find(v => v.name === p.name)
        if (!other || !isDeepStrictEqual(p.value, other.value)) throw new GodotReaderError("UNEXPECTED_RESOURCE_CHANGE", "Parameter value or Variant type changed during text serialization")
      }
    }
    return code
  }
  verify(bytes)
  return { bytes, beforeCode, resourceType: inspected.type, verify, paramChanges: changes }
}
