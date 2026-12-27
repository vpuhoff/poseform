const $ = (s) => document.getElementById(s),
  clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x)),
  add = (a, b) => a.map((v, i) => v + b[i]),
  sub = (a, b) => a.map((v, i) => v - b[i]),
  mul = (a, t) => a.map((v) => v * t),
  dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0),
  unit = (a) => mul(a, 1 / (Math.hypot(...a) || 1)),
  cross = ([a, b, c], [x, y, z]) => [
    b * z - c * y,
    c * x - a * z,
    a * y - b * x,
  ],
  mix = (a, b, t) => add(mul(a, 1 - t), mul(b, t)),
  X = [1, 0, 0],
  Y = [0, 1, 0],
  Z = [0, 0, 1],
  I = [0, 0, 0, 1],
  axis = (a, t) => [...mul(unit(a), Math.sin(t / 2)), Math.cos(t / 2)],
  turn = (a, b) => [
    ...add(
      cross(a, b),
      add(mul(a.slice(0, 3), b[3]), mul(b.slice(0, 3), a[3])),
    ),
    a[3] * b[3] - dot(a.slice(0, 3), b),
  ],
  rotate = (q, v) => add(v, mul(cross(q, add(cross(q, v), mul(v, q[3]))), 2)),
  blend = (a, b, t) => unit(mix(a, dot(a, b) < 0 ? mul(b, -1) : b, t));
function align(a, b) {
  a = unit(a);
  b = unit(b);
  let d = dot(a, b);
  return d < -0.99998
    ? axis(cross(a, Math.abs(a[0]) < 0.9 ? X : Y), Math.PI)
    : unit([...cross(a, b), 1 + d]);
}
function orient(a, b, c, d) {
  let q = align(a, b),
    n = unit(b),
    u = unit(cross(n, rotate(q, c))),
    v = unit(cross(n, d));
  return turn(axis(n, Math.atan2(dot(n, cross(u, v)), dot(u, v))), q);
}
