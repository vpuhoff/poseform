import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'

// The studio's own scripts that need no page, in the order of Poseform.html and app.ts.
const STUDIO = ['../app/js/math.js', '../app/js/model.js', '../app/js/solve.js', '../app/js/controls.js']
const CHECKS = ['./views.js', './contact.js', './anatomy-face.js', './anatomy.js']
const MODEL = new URL('../app/static/model.json.gz', import.meta.url)

/** What the checks take from view.js and bridge.js, which need the page. */
const HOST = `
  let drawData
  var __poseform = {
    limits: ids => ids.map(id => { const f = regions.flatMap(r => Object.values(r.configs).flat()).find(f => f.id === id); return [f.min, f.max] }),
  }`

/** Reads and writes the scripts' top-level bindings, which are not properties of the context. */
const ACCESS = `({
  ranges: () => Object.fromEntries([...['body', 'hands', 'face'].map(id => [id, [0, 100]]),
    ...regions.flatMap(r => Object.values(r.configs).flat()).map(f => [f.id, [f.min, f.max]])]),
  reset: withExample => { Object.assign(state, defaults); pose = withExample ? structuredClone(demoData) : null },
  assign: values => { Object.assign(state, values) },
  state: () => ({ ...state }),
  solve: () => { drawData = solve() },
  bones: () => rig.map(b => ({ name: b.name, position: sub(b.pos, [0, ground, 0]), rotation: b.q })),
  vertices: () => drawData,
  checkPose: (all, part) => __poseform.checkPose(all, part),
  footContact: () => __poseform.footContact(),
  intersections: () => __poseform.intersections(),
})`

export type Values = Record<string, number | boolean>
export type Bone = { name: string, position: number[], rotation: number[] }

/**
 * The studio's solver and pose checks in Node, without a browser. Every core has a pose of its own.
 *
 * It covers the built-in female model, the example pose and the controls. Poses from photos and files and
 * models from .dae go through bridge.js and models.js, which need the page: use the MCP server for them.
 */
export async function createCore() {
  const context: any = createContext({
    structuredClone, DecompressionStream, Response,
    // loadModel() asks for its only file.
    fetch: async () => new Response(await readFile(MODEL)),
  })
  context.window = context
  const load = async (path: string) => {
    const url = new URL(path, import.meta.url)
    runInContext(await readFile(url, 'utf8'), context, { filename: url.pathname })
  }
  for (const path of STUDIO) await load(path)
  runInContext(HOST, context)
  for (const path of CHECKS) await load(path)
  await runInContext('loadModel()', context)

  const app = runInContext(ACCESS, context)
  // Objects of the context have other prototypes; copies behave as usual, also in deepEqual.
  const ranges: Record<string, [number, number]> = structuredClone(app.ranges())
  let solved = false // solving is put off until someone looks at the pose
  const pose = () => { if (!solved) { app.solve(); solved = true } return app }
  const reset = ({ example = true } = {}) => { app.reset(example); solved = false }
  reset()

  return {
    /** Least and most value of every numeric control. */
    ranges,
    state: (): Values => structuredClone(app.state()),
    /** All controls to their defaults, over the example pose or, without it, over the rest pose. */
    reset,
    /** Changes controls by id; a wrong id or value changes nothing. */
    set(values: Values) {
      for (const [id, value] of Object.entries(values)) {
        if (id === 'mirror') {
          if (typeof value !== 'boolean') throw Error('mirror: нужно true или false')
          continue
        }
        if (!Object.hasOwn(ranges, id)) throw Error(`Нет регулятора ${id}`)
        const [min, max] = ranges[id]
        if (typeof value !== 'number' || !(value >= min && value <= max)) throw Error(`${id}: нужно число от ${min} до ${max}`)
      }
      app.assign(values)
      solved = false
    },
    /** Finished joints: metres above the floor and absolute quaternions, as in the JSON export. */
    bones: (): Bone[] => structuredClone(pose().bones()),
    /** 8 numbers per vertex: position, normal, uv. */
    vertices: (): Float32Array => structuredClone(pose().vertices()),
    checkPose: (all = false, part: 'all' | 'body' | 'face' = 'all'): any => structuredClone(pose().checkPose(all, part)),
    footContact: (): any => structuredClone(pose().footContact()),
    intersections: (): any => structuredClone(pose().intersections()),
  }
}
