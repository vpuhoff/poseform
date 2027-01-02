import { z } from 'zod'

/** A saved pose: what get_state writes and load_state reads. */
const point = z.array(z.number()).min(2).max(3).nullable()
const quaternion = z.array(z.number()).length(4).refine(q => Math.hypot(...q) > 1e-6, 'нулевой поворот')
const vector = z.array(z.number()).length(3)
const boneSchema = z.object({ name: z.string(), rotation: quaternion, position: vector.optional(), rest: vector.optional(), offset: vector.optional() })
export const poseSchema = z.object({
  points: z.record(z.string(), point).optional(), world: z.array(point).optional(),
  left: z.array(point).optional(), right: z.array(point).optional(), left2: z.array(point).optional(), right2: z.array(point).optional(),
  expr: z.record(z.string(), z.number()).optional(), head: z.array(z.number()).length(3).optional(),
  neck: vector.optional(), depth: z.boolean().optional(), lean: z.boolean().optional(), // measured on photos from different sides
  aspect: z.number().positive().optional(), sample: z.boolean().optional(),
  bones: z.record(z.string(), quaternion).optional(),
  offsets: z.record(z.string(), vector).optional(),
  shifts: z.array(z.object({ name: z.string(), position: vector.optional() })).optional().catch(undefined), // older files
  source: z.object({ file: z.string().optional(), photos: z.array(z.object({ name: z.string(), yaw: z.number().optional(), pitch: z.number().optional() })).optional() }).optional().catch(undefined),
}).nullable()
export const fileSchema = z.object({ state: z.record(z.string(), z.union([z.number(), z.boolean()])), pose: poseSchema,
  bones: z.array(boneSchema).default([]) })
