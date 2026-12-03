import { tool } from "@opencode-ai/plugin"
import { patchGodotShaderFile } from "./godot_shader_reader/file-writer.ts"
import { parsePatchOps } from "./godot_shader_reader/patch.ts"
import { resolveInputPath } from "./godot_shader_reader/input-path.ts"
import { toPublicError } from "./godot_shader_reader/errors.ts"

export default tool({
  description: "Apply literal, count-asserted Shader patches internally without transferring full source. All ops succeed or no write occurs. setParam changes existing material values, retaining Variant types. createParam/removeParam edit overrides. setProperty edits material settings. setResourceRef changes one slot and replaceDependency migrates a path throughout the material. Mixed edits of two files are rejected. Mandatory official pre/post validation and read-back; returns hashes and unified diff.",
  args: {
    path: tool.schema.string().describe("Material or standalone Shader path"),
    ops: tool.schema.array(tool.schema.union([
      tool.schema.object({ setParam: tool.schema.object({ name: tool.schema.string(), value: tool.schema.unknown(), type: tool.schema.string().optional(), internal_resource_index: tool.schema.number().int().nonnegative().optional(), expected_value: tool.schema.unknown().optional() }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ createParam: tool.schema.object({ name: tool.schema.string(), internal_resource_index: tool.schema.number().int().nonnegative().optional(), type: tool.schema.string(), value: tool.schema.unknown() }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ removeParam: tool.schema.object({ name: tool.schema.string(), internal_resource_index: tool.schema.number().int().nonnegative().optional() }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ setProperty: tool.schema.object({ name: tool.schema.string(), internal_resource_index: tool.schema.number().int().nonnegative().optional(), value: tool.schema.unknown() }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ setResourceRef: tool.schema.object({ name: tool.schema.string(), internal_resource_index: tool.schema.number().int().nonnegative().optional(), slot: tool.schema.enum(["uniform","property"]), target: tool.schema.union([tool.schema.object({ path: tool.schema.string(), type: tool.schema.string() }).strict(), tool.schema.object({ internal_resource_index: tool.schema.number().int().nonnegative() }).strict(), tool.schema.null()]) }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ replaceDependency: tool.schema.object({ from: tool.schema.string(), to: tool.schema.string() }).strict(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ find: tool.schema.string(), replace: tool.schema.string(), expect: tool.schema.number().int().positive() }).strict(),
      tool.schema.object({ delete_lines: tool.schema.tuple([tool.schema.number().int().positive(), tool.schema.number().int().positive()]), expected_text: tool.schema.string(), expect: tool.schema.literal(1) }).strict(),
    ])).describe("Sequential operations; delete_lines uses current 1-based inclusive lines and requires exact expected_text including line endings"),
    expected_resource_hash: tool.schema.string().optional().describe("Expected SHA-256 of material file bytes, guards parameter edits"),
    expected_hash: tool.schema.string().optional().describe("Expected SHA-256 of full decoded source"),
    project_root: tool.schema.string().optional(),
    shader_path: tool.schema.string().optional(),
    dry_run: tool.schema.boolean().optional().describe("Validate temp read-back and return diff; do not replace original"),
    godot_version: tool.schema.string().optional().describe("Validator profile: auto-detected for resources/projects; set 4.x for standalone Godot 4 source"),
    renderer: tool.schema.string().optional().describe("Validator renderer: gles3 for 3.6, dummy for 4.x"),
  },
  async execute(args, context) {
    try {
      const target = resolveInputPath(args.path, context.worktree)
      const result = await patchGodotShaderFile(target, parsePatchOps(args.ops), {
        expectedResourceHash: args.expected_resource_hash, expectedHash: args.expected_hash, dryRun: args.dry_run,
        godotVersion: args.godot_version, renderer: args.renderer,
        ...(args.project_root === undefined ? {} : { projectRoot: resolveInputPath(args.project_root, context.worktree) }),
        ...(args.shader_path === undefined ? {} : { shaderPath: resolveInputPath(args.shader_path, context.worktree) }),
      })
      return JSON.stringify({ success: true, path: target, ...result }, null, 2)
    } catch (error) { return JSON.stringify({ success: false, error: toPublicError(error) }, null, 2) }
  },
})
