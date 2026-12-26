/** A 1×1 orange PNG. */
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP43+DwHwAHAAK/K9fH4gAAAABJRU5ErkJggg==', 'base64')

/** The smallest useful model: a box 180 cm tall on the given bones, Z up, in centimetres, with quad faces. */
export function box(bones: string[]) {
  const names = bones.map(b => `b__${b}__`), z = (i: number) => 20 + i % 150, x = (i: number) => i % 7 * 3 + 1
  const floats = (id: string, data: number[], stride: number) =>
    `<source id="${id}"><float_array id="${id}-a" count="${data.length}">${data.join(' ')}</float_array><technique_common><accessor source="#${id}-a" count="${data.length / stride}" stride="${stride}"/></technique_common></source>`
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i => [i & 1 ? 20 : -20, i & 2 ? 15 : -15, i & 4 ? 180 : 0])
  const faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]
  const normals = [0, 0, -1, 0, 0, 1, 0, -1, 0, 0, 1, 0, -1, 0, 0, 1, 0, 0]
  return `\uFEFF<?xml version="1.0"?><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><unit name="centimeter" meter="0.01"/><up_axis>Z_UP</up_axis></asset>
<library_images><image id="img"><init_from>textures/Hero_diffuse.png</init_from></image></library_images>
<library_effects><effect id="fx"><profile_COMMON>
<newparam sid="surf"><surface type="2D"><init_from>img</init_from></surface></newparam><newparam sid="samp"><sampler2D><source>surf</source></sampler2D></newparam>
<technique sid="common"><phong><diffuse><texture texture="samp" texcoord="UV"/></diffuse></phong></technique></profile_COMMON></effect></library_effects>
<library_geometries><geometry id="g"><mesh>${floats('pos', corners.flat(), 3)}${floats('nor', normals, 3)}${floats('uv', [0, 0, 1, 0, 1, 1, 0, 1], 2)}
<vertices id="ver"><input semantic="POSITION" source="#pos"/></vertices>
<polylist count="6"><input semantic="VERTEX" source="#ver" offset="0"/><input semantic="NORMAL" source="#nor" offset="1"/><input semantic="TEXCOORD" source="#uv" offset="2" set="0"/>
<vcount>4 4 4 4 4 4</vcount><p>${faces.map((f, n) => f.map((v, k) => `${v} ${n} ${k}`).join(' ')).join(' ')}</p></polylist></mesh></geometry></library_geometries>
<library_controllers><controller id="c"><skin source="#g"><source id="j"><Name_array id="j-a" count="${names.length}">${names.join(' ')}</Name_array></source>
${floats('ibm', names.flatMap((_, i) => [1, 0, 0, -x(i), 0, 1, 0, 0, 0, 0, 1, -z(i), 0, 0, 0, 1]), 16)}${floats('w', [1], 1)}
<joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRIX" source="#ibm"/></joints>
<vertex_weights count="8"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/><vcount>1 1 1 1 1 1 1 1</vcount><v>${'0 0 '.repeat(8)}</v></vertex_weights></skin></controller></library_controllers>
<library_visual_scenes><visual_scene id="s">${names.map((n, i) => `<node id="${n}" sid="${n}" type="JOINT"><translate>${x(i)} 0 ${z(i)}</translate></node>`).join('')}
<node id="Box" name="Box"><instance_controller url="#c"/></node></visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#s"/></scene></COLLADA>`
}
