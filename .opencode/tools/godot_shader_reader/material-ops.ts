import { isDeepStrictEqual } from "node:util"
import { checkedValue } from "./material-params.ts"
import { GodotReaderError } from "./errors.ts"
import type { BinaryResourceModel } from "./resource.ts"
import { VARIANT, type VariantValue } from "./variant.ts"
import type { ParamPatchOp } from "./patch.ts"

type Selector = { name: string; internal_resource_index?: number }
type Target = { path: string; type: string } | { internal_resource_index: number } | null
export type MaterialOp = ParamPatchOp
  | { createParam: Selector & { type: string; value: unknown }; expect: number }
  | { removeParam: Selector; expect: number }
  | { setProperty: Selector & { value: unknown }; expect: number }
  | { setResourceRef: Selector & { target: Target; slot: "uniform" | "property" }; expect: number }
  | { replaceDependency: { from: string; to: string }; expect: number }

const fields = {
  createParam: ["name", "type", "value"], removeParam: ["name"], setProperty: ["name", "value"],
  setResourceRef: ["name", "slot", "target"], replaceDependency: ["from", "to"],
}
function invalid(message: string): never { throw new GodotReaderError("INVALID_PATCH", message) }
const indexValid = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0
const validString = (v: unknown) => typeof v === "string" && v.length > 0 && !v.includes("\0")
export function parseMaterialOp(op: Record<string, any>): MaterialOp | undefined {
  for (const [kind, required] of Object.entries(fields)) {
    if (!Object.hasOwn(op, kind)) continue
    const p = op[kind]
    const allowed = kind === "replaceDependency" ? required : [...required, "internal_resource_index"]
    if (Object.keys(op).length !== 2 || !p || typeof p !== "object" || !required.every(k => Object.hasOwn(p, k)) ||
        Object.keys(p).some(k => !allowed.includes(k)) || (p.internal_resource_index !== undefined && !indexValid(p.internal_resource_index))) invalid("Invalid fields for " + kind)
    if (kind === "replaceDependency") {
      if (!validString(p.from) || !validString(p.to)) invalid("Dependency paths must be nonempty strings")
    } else if (typeof p.name !== "string" || !/^[A-Za-z_]\w*$/.test(p.name)) invalid("Invalid property or uniform name")
    if (kind === "createParam" && !validString(p.type)) invalid("createParam requires a Variant type")
    if (kind === "setResourceRef") {
      if (!["property", "uniform"].includes(p.slot)) invalid("Invalid resource slot")
      const t = p.target
      if (t !== null && !(t && typeof t === "object" && (Object.keys(t).length === 1 && indexValid(t.internal_resource_index) ||
          Object.keys(t).length === 2 && validString(t.path) && validString(t.type)))) invalid("Invalid resource target")
    }
    return op as MaterialOp
  }
}

function internalId(model: BinaryResourceModel, index: number) {
  const r = model.parsedInternalResources[index]
  if (!r || index === model.parsedInternalResources.length - 1) invalid("Expected a subresource index")
  if (model.versionMajor === 4 && (model.reservedFields[0]! & 1)) return index
  const match = /^local:\/\/(\d+)$/.exec(r.path)
  if (!match) invalid("Missing numeric subresource ID")
  return Number(match[1])
}

function reference(model: BinaryResourceModel, target: Target, text: boolean, property: string): VariantValue {
  if (target === null) return { type: "nil", type_id: VARIANT.NIL, value: null }
  const internal = "internal_resource_index" in target
  const type = internal ? model.parsedInternalResources[target.internal_resource_index]?.type : target.type
  if ((property === "shader" && type !== "Shader") || (property === "next_pass" && !type?.endsWith("Material") && !type?.endsWith("Material3D"))) invalid("Resource type incompatible with " + property)
  if (internal) return { type: "object", type_id: VARIANT.OBJECT, value: { kind: "internal_resource", index: internalId(model, target.internal_resource_index) } }
  let index = model.externalResources.findIndex(e => e.type === target.type && e.path === target.path)
  if (index < 0) {
    index = model.externalResources.length
    model.externalResources.push({ ...target, ...(!text && model.versionMajor === 4 && (model.reservedFields[0]! & 2) ? { uid: "18446744073709551615" } : {}) })
  }
  return { type: "object", type_id: VARIANT.OBJECT, value: { kind: "external_resource_index", index, resource: model.externalResources[index] } }
}

function* objectReferences(v: VariantValue): Generator<any> {
  if (v.type === "object") yield v.value
  if (v.type === "array") for (const item of v.value as VariantValue[]) yield* objectReferences(item)
  if (v.type === "dictionary") for (const entry of v.value as { key: VariantValue; value: VariantValue }[]) {
    yield* objectReferences(entry.key)
    yield* objectReferences(entry.value)
  }
}

export function applyMaterialOps(model: BinaryResourceModel, ops: MaterialOp[], text = false) {
  const changes: unknown[] = []
  const prefix = model.versionMajor === 4 ? "shader_parameter/" : "shader_param/"
  const real64 = text || (model.versionMajor === 4 && !!(model.reservedFields[0]! & 4))
  for (const [opIndex, op] of ops.entries()) {
    let count = 0
    if ("replaceDependency" in op) {
      const { from, to } = op.replaceDependency
      const refs: { property: string; internal_resource_index: number; ref: any }[] = []
      for (const r of model.parsedInternalResources) for (const p of r.properties) {
        for (const ref of objectReferences(p.value)) refs.push({ property: p.name, internal_resource_index: r.index, ref })
      }
      for (const { property, internal_resource_index, ref } of refs.filter(v => v.ref.kind === "external_resource" && v.ref.path === from)) {
        changes.push({ property, internal_resource_index, before: { ...ref }, after: { ...ref, path: to } })
        ref.path = to
        count++
      }
      for (const [index, entry] of model.externalResources.entries()) {
        if (entry.path !== from) continue
        const before = { ...entry }
        entry.path = op.replaceDependency.to
        if (entry.uid !== undefined && before.path !== entry.path) {
          if (text) delete entry.uid
          else entry.uid = "18446744073709551615"
        }
        const bindings = refs.filter(v => v.ref.kind === "external_resource_index" && v.ref.index === index)
          .map(({ property, internal_resource_index }) => ({ property, internal_resource_index }))
        changes.push({ external_resource_index: index, bindings, before, after: { ...entry } })
        count++
      }
    } else {
      const p = "setParam" in op ? op.setParam : "createParam" in op ? op.createParam : "removeParam" in op ? op.removeParam : "setProperty" in op ? op.setProperty : op.setResourceRef
      const ordinary = "setProperty" in op || ("setResourceRef" in op && op.setResourceRef.slot === "property")
      const key = ordinary ? p.name : prefix + p.name
      for (const r of model.parsedInternalResources.filter(r => r.type === "ShaderMaterial" && (p.internal_resource_index === undefined || r.index === p.internal_resource_index))) {
        const prop = r.properties.find(v => v.name === key)
        const old = prop ? structuredClone(prop.value) : null
        let value: VariantValue | null
        if ("removeParam" in op) {
          if (!prop) continue
          value = null
        } else if ("setResourceRef" in op) {
          const target = op.setResourceRef.target
          if (target && "internal_resource_index" in target && target.internal_resource_index >= r.index)
            invalid("Internal resource targets must precede the owning material")
          if (ordinary && !["shader", "next_pass"].includes(key)) invalid("Supported reference properties are shader and next_pass")
          if (prop && !["nil", "object"].includes(prop.value.type)) invalid("Selected slot contains a scalar value")
          value = reference(model, op.setResourceRef.target, text, key)
        } else if ("setParam" in op) {
          if (!prop) continue
          const patch = op.setParam
          if (patch.type !== undefined && patch.type !== prop.value.type) invalid("setParam.type must match the existing Variant type")
          if ("expected_value" in patch && !isDeepStrictEqual(patch.expected_value, old?.value)) throw new GodotReaderError("PATCH_EXPECT_MISMATCH", "Parameter old-value assertion failed")
          value = { ...prop.value, value: checkedValue(prop.value.type, patch.value, real64) }
        } else {
          if ("createParam" in op && prop && prop.value.type !== "nil" && (prop.value.value as any)?.kind !== "empty") continue
          const ordinaryTypes: Record<string, string> = { resource_name: "string", render_priority: "int", resource_local_to_scene: "bool" }
          const type = "createParam" in op ? op.createParam.type : ordinaryTypes[key]
          if (!type) invalid("Unsupported material property " + key)
          const stored = text && type === "real" ? "double" : type
          const aliases: Record<string, string> = { basis: "MATRIX3", transform2d: "MATRIX32" }
          const id = VARIANT[(aliases[stored] ?? stored.toUpperCase()) as keyof typeof VARIANT]
          const input = "createParam" in op ? op.createParam.value : op.setProperty.value
          if (!id || (model.versionMajor === 3 && id >= 42)) invalid("Unsupported Variant type " + type)
          if (key === "render_priority" && (Number(input) < -128 || Number(input) > 127)) invalid("render_priority must be in [-128,127]")
          value = { type: stored, type_id: id, value: checkedValue(stored, input, real64) }
        }
        if (!value && prop) r.properties.splice(r.properties.indexOf(prop), 1)
        else if (value && prop) prop.value = value
        else if (value) {
          r.properties.push({ name: key, offset: 0, value })
          if (!text && !model.stringTable.includes(key)) model.stringTable.push(key)
        }
        changes.push({ internal_resource_index: r.index, name: p.name, before: old, after: structuredClone(value) })
        count++
      }
    }
    if (count !== op.expect) throw new GodotReaderError("PATCH_EXPECT_MISMATCH", "Material operation count assertion failed", { details: { op_index: opIndex, expected: op.expect, actual: count } })
  }
  return changes
}
