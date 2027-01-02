import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'
import { z } from 'zod'
import type { PoseFile } from './parts.ts'
import { fileSchema, poseSchema } from './pose-file.ts'
import { evaluatePose } from './report.ts'

// The studio's own scripts that need no page, in the order of Poseform.html and app.ts.
const STUDIO = ['../app/js/math.js', '../app/js/model.js', '../app/js/solve.js', '../app/js/controls.js']
const CHECKS = ['./views.js', './pose.js', './contact.js', './anatomy-face.js', './anatomy.js']
const MODEL = new URL('../app/static/model.json.gz', import.meta.url)

/** What the checks take from view.js and bridge.js, which need the page. */
const HOST = `
  let drawData
  var __poseform = {
    limits: ids => ids.map(id => { const f = regions.flatMap(r => Object.values(r.configs).flat()).find(f => f.id === id); return [f.min, f.max] }),
    apply: next => { Object.assign(state, next); drawData = solve() },
  }`

/** Reads and writes the scripts' top-level bindings, which are not properties of the context. */
const ACCESS = `({
  ranges: () => Object.fromEntries([...['body', 'hands', 'face'].map(id => [id, [0, 100]]),
    ...regions.flatMap(r => Object.values(r.configs).flat()).map(f => [f.id, [f.min, f.max]])]),
  example: () => demoData,
  get: () => ({ state: { ...state }, pose }),
  put: next => { Object.assign(state, next.state); if (next.pose !== undefined) pose = next.pose },
  defaults: () => ({ ...defaults }),
  fromFile: (state, pose, bones) => __pose.fromFile(state, pose, bones, 0),
  solve: () => { drawData = solve() },
  bones: () => __pose.bones(),
  vertices: () => drawData,
  checkPose: (all, part) => __poseform.checkPose(all, part),
  footContact: () => __poseform.footContact(),
  intersections: () => __poseform.intersections(),
  placeHand: (side, target, palm, hold) => __poseform.placeHand(side, target, palm, hold),
  sitOnFloor: () => __poseform.sitOnFloor(),
  resolveIntersections: sides => __poseform.resolveIntersections(sides),
  handsOffFace: () => __poseform.handsOffFace(),
  pressHand: (side, reach) => __poseform.pressHand(side, reach),
})`

const FLAGS = ['mirror', 'texture', 'bones']

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw Error('Это не поза Poseform: ' + z.prettifyError(parsed.error))
  return parsed.data
}

export type Values = Record<string, number | boolean>
export type Bone = PoseFile['bones'][number] & { position: number[] }

/**
 * The studio's solver and pose checks in Node, without a browser. Every core has a pose of its own.
 *
 * It covers the built-in female model with the controls and any pose: the example, one recognised on photos or
 * a saved file. Recognition itself and models from .dae need the page: use the MCP server for them.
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
  const put = (next: { state?: Values, pose?: unknown }) => { app.put(structuredClone(next)); solved = false }
  const reset = ({ example = true } = {}) => put({ state: app.defaults(), pose: example ? app.example() : null })
  /** Like put(), but a pose the solver cannot digest changes nothing. */
  const attempt = (next: { state?: Values, pose?: unknown }) => {
    const before = structuredClone(app.get())
    try {
      put(next)
      if (!pose().vertices().every(Number.isFinite)) throw Error('Поза даёт некорректную геометрию')
    } catch (e) { put(before); throw e }
  }
  const check = (values: Values) => {
    for (const [id, value] of Object.entries(values)) {
      if (FLAGS.includes(id)) {
        if (typeof value !== 'boolean') throw Error(`${id}: нужно true или false`)
        continue
      }
      if (!Object.hasOwn(ranges, id)) throw Error(`Нет регулятора ${id}`)
      const [min, max] = ranges[id]
      if (typeof value !== 'number' || !(value >= min && value <= max)) throw Error(`${id}: нужно число от ${min} до ${max}`)
    }
  }
  reset()

  return {
    /** Least and most value of every numeric control. */
    ranges,
    state: (): Values => structuredClone(app.get().state),
    /** All controls to their defaults, over the example pose or, without it, over the rest pose. */
    reset,
    /** Changes controls by id; a wrong id or value changes nothing. */
    set(values: Values) {
      check(values)
      put({ state: values })
    },
    /** Puts a recognised pose (`pose` of a saved file) under the controls, which stay as they are. */
    setPose(recognised: unknown) { attempt({ pose: parse(poseSchema, recognised) }) },
    /**
     * Shows a saved file the way load_state does. Returns 0, or by how many degrees the photo points would
     * have missed the pose: then it is taken from the finished bones and the controls start from zero.
     */
    load(file: unknown): number {
      const { state: { sex = 0, ...values }, pose: saved, bones } = parse(fileSchema, file)
      if (Number(sex)) throw Error('Файл сохранён на другой модели, а в ядре только встроенная женская. Позу без правок можно взять через setPose(file.pose)')
      check(values)
      const next = structuredClone(app.fromFile(...structuredClone([{ ...app.defaults(), ...values }, saved, bones])))
      solved = false // comparing with the file moved the bones
      attempt(next)
      return next.differs
    },
    /** The pose as get_state and export write it. */
    file: (): PoseFile => structuredClone({ ...pose().get(), axes: 'Y up, Z forward', bones: app.bones() }),
    /** Finished joints: metres above the floor and absolute quaternions, as in the JSON export. */
    bones: (): Bone[] => structuredClone(pose().bones()),
    /** 8 numbers per vertex: position, normal, uv. */
    vertices: (): Float32Array => structuredClone(pose().vertices()),
    checkPose: (all = false, part: 'all' | 'body' | 'face' = 'all'): any => structuredClone(pose().checkPose(all, part)),
    footContact: (): any => structuredClone(pose().footContact()),
    intersections: (): any => structuredClone(pose().intersections()),
    /** The three checks above as one list of problems; valid is false if any of them is an error. */
    evaluatePose() {
      const app = pose()
      return evaluatePose(structuredClone({ pose: app.checkPose(false, 'all'), clashes: app.intersections(), contact: app.footContact() }))
    },
    /** Takes the hands and forearms out of the body with a small change; with a photo, mostly along its depth. */
    resolveIntersections: (sides: ('L' | 'R')[] = ['L', 'R']): any => structuredClone(pose().resolveIntersections(sides)),
    /** Lowers a sitting figure until the seat and the feet are on the floor; throws if it does not sit. Gaps are in centimetres. */
    sitOnFloor: (): any => structuredClone(pose().sitOnFloor()),
    /** Hands that the photo shows over the face while the model holds them far from it; gaps are in centimetres. */
    handsOffFace: (): any => structuredClone(pose().handsOffFace()),
    /** Puts a hand on a place of the body, as place_hand does; changes the controls of this arm. hold: keep its look in the photo, by default if there is one. */
    placeHand: (side: 'L' | 'R', target: string, palm: 'in' | 'out' | 'keep' = 'in', hold?: boolean): any => structuredClone(pose().placeHand(side, target, palm, hold)),
    /** Brings a hand that is almost there onto the body; changes the controls of this arm. Gaps are in centimetres. */
    pressHand: (side: 'L' | 'R', reach = 5): any => structuredClone(pose().pressHand(side, reach)),
  }
}
