import { isDeepStrictEqual } from "node:util"
import { readGodotShaderFile, readStoredMaterial, type ShaderFileReadOptions } from "./file-reader.ts"
import { unifiedDiff } from "./source-info.ts"

export async function diffGodotMaterials(beforePath: string, afterPath: string, beforeOptions: ShaderFileReadOptions = {}, afterOptions: ShaderFileReadOptions = {}, storedOnly = false) {
  const read = async (file: string, options: ShaderFileReadOptions) => {
    if (storedOnly) return { ...await readStoredMaterial(file, options.zstdDecoder), shader: undefined }
    return readGodotShaderFile(file, { ...options, params: true })
  }
  const [before, after] = await Promise.all([
    read(beforePath, beforeOptions),
    read(afterPath, afterOptions),
  ])
  const rows: Array<Record<string, unknown>> = []
  // Internal paths often include filenames. Pair root with root and subresources by local path.
  const flatten = (result: typeof before) => new Map((result.params?.materials ?? []).flatMap((m, i, all) => m.properties.map(p => {
    const key = `${i === all.length - 1 ? "root" : m.path}/${p.name}`
    const value = p.external_resource ? { type: p.type, type_id: p.type_id, texture: { type: p.external_resource.type, path: p.external_resource.path } } : { type: p.type, type_id: p.type_id, value: p.internal_resource ?? p.value }
    return [key, value] as const
  })))
  const a = flatten(before), b = flatten(after)
  for (const key of new Set([...a.keys(), ...b.keys()])) if (!isDeepStrictEqual(a.get(key), b.get(key))) {
    rows.push({ parameter: key, change: !a.has(key) ? "added" : !b.has(key) ? "removed" : "changed", before: a.get(key) ?? null, after: b.get(key) ?? null })
  }
  const ordinary = (result: typeof before) => new Map((result.params?.materials ?? []).flatMap((m, i, all) => m.material_properties.map(p =>
    [`${i === all.length - 1 ? "root" : m.path}/${p.name}`, p.external_resource ?? p.internal_resource ?? { type: p.type, value: p.value }] as const)))
  const left = ordinary(before), right = ordinary(after)
  const property_diff = [...new Set([...left.keys(), ...right.keys()])].filter(k => !isDeepStrictEqual(left.get(k), right.get(k))).map(k => ({
    parameter: k, change: !left.has(k) ? "added" : !right.has(k) ? "removed" : "changed", before: left.get(k) ?? null, after: right.get(k) ?? null,
  }))
  const dependencies = (r: typeof before) => new Set((r.params?.external_resources ?? []).map(e => JSON.stringify([e.type, e.path, e.uid])))
  const oldDeps = dependencies(before), newDeps = dependencies(after)
  const changedDeps = (a: Set<string>, b: Set<string>) => [...a].filter(k => !b.has(k)).map(k => { const [type, path, uid] = JSON.parse(k); return { type, path, uid } })
  const dependency_diff = { added: changedDeps(newDeps, oldDeps), removed: changedDeps(oldDeps, newDeps) }
  const code_diff = before.shader && after.shader ? unifiedDiff(before.shader.code, after.shader.code, `${before.path} -> ${after.path}`) : undefined
  const cell = (value: unknown) => JSON.stringify(value).replace(/\|/g, "\\|").replace(/\n/g, " ")
  const difference_table = ["| 参数 | 变化 | 修改前 | 修改后 |", "| --- | --- | --- | --- |", ...[...rows, ...property_diff].map(r => `| ${cell(r.parameter)} | ${r.change} | ${cell(r.before)} | ${cell(r.after)} |`)].join("\n")
  return { property_diff, dependency_diff, difference_table, before_path: before.path, after_path: after.path, equal: !code_diff && !rows.length && !property_diff.length, shader: { compared: !storedOnly, changed: storedOnly ? null : !!code_diff, before_hash: before.shader?.hash, after_hash: after.shader?.hash, diff: code_diff }, parameter_diff: rows }
}
