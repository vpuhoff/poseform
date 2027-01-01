let centerX = 0,
  fitScale = 1,
  centerY = 0.943;
let camera = { yaw: 0, pitch: 0.025, zoom: 1, dx: 0, dy: 0, grid: true },
  gl,
  buffer,
  ibuffer,
  prog,
  drawData,
  textures = [],
  W,
  H,
  scale,
  C,
  U,
  D,
  ox,
  oy;
const files = ["static/albedo.png", "static/normal.png", "static/specular.png"];
async function renderer() {
  gl = $("scene").getContext("webgl", {
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  if (!gl) {
    let img = new Image();
    img.src = files[0];
    await img.decode();
    let cvs = document.createElement("canvas");
    cvs.width = img.width;
    cvs.height = img.height;
    let ctx = cvs.getContext("2d");
    ctx.drawImage(img, 0, 0);
    let pixels = ctx.getImageData(0, 0, img.width, img.height).data;
    textures[0] = ([u, v]) => {
      let i =
        4 *
        (clamp(Math.floor(v * img.height), 0, img.height - 1) * img.width +
          clamp(Math.floor(u * img.width), 0, img.width - 1));
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    };
    return;
  }
  prog = gl.createProgram();
  function shader(type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw Error(gl.getShaderInfoLog(s));
    gl.attachShader(prog, s);
  }
  shader(
    gl.VERTEX_SHADER,
    `attribute vec3 pos,normal;attribute vec2 coords;varying vec2 uv;varying vec3 N;
 uniform vec3 right,up,depth;uniform vec4 proj;
 void main(){N=vec3(dot(normal,right),dot(normal,up),dot(normal,depth));uv=coords;
 gl_Position=vec4(dot(pos,right)*proj.x+proj.z,dot(pos,up)*proj.y+proj.w,-dot(pos,depth)*0.22,1.);}`,
  );
  shader(
    gl.FRAGMENT_SHADER,
    `precision highp float;varying vec2 uv;varying vec3 N;uniform sampler2D albedo,bump,spec;uniform bool textured;
 void main(){
 vec4 tex=texture2D(albedo,uv);if(tex.a<.32)discard;
 vec3 n=normalize(N);if(n.z<0.)n=-n;
 vec2 rg=texture2D(bump,uv).rg-.5;
 if(textured)n=normalize(n+vec3(rg*.32,0.));
 vec3 key=normalize(vec3(-.55,.76,.64));
 float light=max(0.,dot(n,key));float fill=max(0.,dot(n,normalize(vec3(.65,.4,.18))));
 float rim=pow(1.-max(n.z,0.),3.);
 vec3 base=textured?tex.rgb:vec3(.79,.79,.81);
 float sh=pow(max(0.,dot(n,normalize(key+vec3(0.,0.,1.)))),24.);
 vec3 col=base*(vec3(.54,.53,.55)+vec3(.65,.63,.61)*light+vec3(.21,.23,.28)*fill)+rim*vec3(.18,.20,.25)+sh*(.055+.10*texture2D(spec,uv).r);
 gl_FragColor=vec4(col,1.);}`,
  );
  gl.linkProgram(prog);
  gl.useProgram(prog);
  gl.enable(gl.DEPTH_TEST);
  buffer = gl.createBuffer();
  ibuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuffer);
  for (let [name, n, offset] of [
    ["pos", 3, 0],
    ["normal", 3, 12],
    ["coords", 2, 24],
  ]) {
    let a = gl.getAttribLocation(prog, name);
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, n, gl.FLOAT, false, 32, offset);
  }
  await Promise.all(
    files.map(async (src, i) => {
      // Same options as decode() in src/models.js.
      let img = await createImageBitmap(await (await fetch(src)).blob(), {
        premultiplyAlpha: "none",
        colorSpaceConversion: "none",
      });
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        gl.LINEAR_MIPMAP_LINEAR,
      );
      gl.generateMipmap(gl.TEXTURE_2D);
      img.close(); // WebGL has its own copy; the decoded pixels would take tens of megabytes
      gl.uniform1i(
        gl.getUniformLocation(prog, ["albedo", "bump", "spec"][i]),
        i,
      );
    }),
  );
}
function upload() {
  drawData = solve();
  let left = Infinity,
    right = -Infinity,
    top = 0;
  for (let i = 0; i < drawData.length; i += 8) {
    left = Math.min(left, drawData[i]);
    right = Math.max(right, drawData[i]);
    top = Math.max(top, drawData[i + 1]);
  }
  centerX = (left + right) / 2;
  centerY = top / 2;
  fitScale = Math.max(1.32, (right - left) * 1.17);
  if (!gl) return;
  gl.bufferData(gl.ARRAY_BUFFER, drawData, gl.DYNAMIC_DRAW);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
}
const project = (p) => [ox + dot(C, p) * scale, oy - dot(U, p) * scale];
function paint(meshOnly = false) {
  let target = $("scene");
  const { yaw: a, pitch: b, zoom, dx, dy } = camera;
  C = [Math.cos(a), 0, -Math.sin(a)];
  D = [Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b)];
  U = cross(D, C);
  if (!meshOnly) {
    W = target.clientWidth;
    H = target.clientHeight;
    scale =
      Math.min((H - 148) / Math.max(1.95, centerY * 2.08), W / fitScale) * zoom;
    ox = W * 0.5 + dx - centerX * scale * C[0];
    oy = H * 0.5 - 6 + dy + scale * (centerY * Math.cos(b) + centerX * U[0]);
  }
  if (!meshOnly && typeof trackPart === "function") trackPart();
  let res = Math.min(2, devicePixelRatio || 1);
  for (let can of meshOnly ? [target] : [target, $("floor"), $("overlay")]) {
    if (
      can.width !== Math.round(W * res) ||
      can.height !== Math.round(H * res)
    ) {
      can.width = Math.round(W * res);
      can.height = Math.round(H * res);
    }
  }
  if (gl) {
    gl.viewport(0, 0, target.width, target.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    let loc = (k) => gl.getUniformLocation(prog, k);
    gl.uniform3fv(loc("right"), C);
    gl.uniform3fv(loc("up"), U);
    gl.uniform3fv(loc("depth"), D);
    gl.uniform4f(
      loc("proj"),
      (scale * 2) / W,
      (scale * 2) / H,
      (ox * 2) / W - 1,
      1 - (oy * 2) / H,
    );
    gl.uniform1i(loc("textured"), +state.texture);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
  } else software(target, res);
  if (meshOnly) return;
  function ctx(id) {
    let c = $(id).getContext("2d");
    c.setTransform(res, 0, 0, res, 0, 0);
    c.clearRect(0, 0, W, H);
    return c;
  }
  let bg = ctx("floor"),
    fg = ctx("overlay");
  if (camera.grid) {
    bg.save();
    bg.translate(ox, oy);
    let angle = Math.max(0.1, Math.sin(b + 0.16)),
      size = scale * 0.245;
    for (let s of [-1, 1])
      for (let i = -40; i <= 40; i++) {
        bg.beginPath();
        let u = a + s * 0.68;
        for (let j = -32; j < 33; j++) {
          let x = size * (Math.cos(u) * i - Math.sin(u) * j),
            z = size * (Math.cos(u) * j + Math.sin(u) * i),
            k = 1 / Math.max(0.12, 1 - z / (scale * 4));
          bg.lineTo(x * k, angle * z * k);
        }
        bg.lineWidth = 0.85;
        bg.strokeStyle = "#ffffff21";
        bg.stroke();
      }
    bg.globalCompositeOperation = "destination-in";
    let grad = bg.createLinearGradient(0, -scale * 0.57, 0, scale * 0.32);
    grad.addColorStop(0, "#0000");
    grad.addColorStop(0.64, "#0009");
    grad.addColorStop(1, "#000f");
    bg.fillStyle = grad;
    bg.fillRect(-ox, -oy, W, H);
    bg.restore();
  }
  for (let x of ["L_Foot", "R_Foot", null]) {
    let [cx, cy] = project(x ? [B[x].pos[0], 0, B[x].pos[2]] : [0, 0, 0]);
    bg.save();
    bg.translate(cx, cy);
    bg.scale(scale * (x ? 0.24 : 0.66), scale * (x ? 0.046 : 0.109));
    let grad = bg.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, x ? "#090a0dcc" : "#090a0d88");
    grad.addColorStop(1, "#090a0d00");
    bg.fillStyle = grad;
    bg.fillRect(-1, -1, 2, 2);
    bg.restore();
  }
  if (state.bones) {
    let pp = (n) => project(sub(B[n].pos, [0, ground, 0]));
    for (let s of ["L_", "R_"]) {
      for (let path of [
        [
          "Head",
          "Neck",
          "Spine2",
          "Spine1",
          "Spine0",
          "ROOT_bind",
          s + "Thigh",
          s + "Calf",
          s + "Foot",
          s + "Toe",
        ],
        ["Spine2", s + "UpperArm", s + "Forearm", s + "Hand"],
        ...digits.map((k) => [s + "Hand", s + k + 0, s + k + 1, s + k + 2]),
      ]) {
        skeleton(
          fg,
          path.map(pp),
          path.length === 4 && path[0] !== "Spine2" ? 1.8 : 4,
        );
      }
    }
  }
  let ax = $("axes").getContext("2d");
  ax.clearRect(0, 0, 176, 176);
  let coords = [
    [X, "#ff7469", "X"],
    [Y, "#94d695", "Y"],
    [Z, "#7eaaff", "Z"],
  ];
  for (let [v, col, name] of coords.sort(
    (p, q) => dot(p[0], D) - dot(q[0], D),
  )) {
    let x = 88 + dot(v, C) * 55,
      y = 88 - dot(v, U) * 55;
    ax.strokeStyle = col;
    ax.lineWidth = 3;
    ax.beginPath();
    ax.moveTo(88, 88);
    ax.lineTo(x, y);
    ax.stroke();
    ax.fillStyle = col;
    ax.beginPath();
    ax.arc(x, y, 16, 0, 7);
    ax.fill();
    ax.fillStyle = "#13161c";
    ax.font = "bold 20px Arial";
    ax.textAlign = "center";
    ax.fillText(name, x, y + 7);
  }
}
function skeleton(c, pts, r) {
  c.save();
  c.lineWidth = r * 0.58;
  c.strokeStyle = "#ff9155";
  c.beginPath();
  for (let pt of pts)
    if (pt) c.lineTo(...pt);
    else c.moveTo(0, 0);
  c.stroke();
  for (let pt of pts)
    if (pt) {
      c.beginPath();
      c.arc(...pt, r, 0, 7);
      c.fillStyle = "#ff8144";
      c.fill();
      c.strokeStyle = "#fff";
      c.lineWidth = Math.max(1, r * 0.32);
      c.stroke();
    }
  c.restore();
}
function software(canvas, r) {
  const ctx = canvas.getContext("2d");
  ctx.setTransform(r, 0, 0, r, 0, 0);
  ctx.clearRect(0, 0, W, H);
  let pts = model.map((v, i) => {
    let q = drawData.subarray(i * 8, i * 8 + 3);
    return [...project(q), dot(q, D)];
  });
  let tri = [];
  for (let i = 0; i < indices.length; i += 3) {
    let a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    tri.push([pts[a][2] + pts[b][2] + pts[c][2], a, b, c]);
  }
  for (let [, a, b, c] of tri.sort((a, b) => a[0] - b[0])) {
    let n = drawData.subarray(a * 8 + 3, a * 8 + 6),
      v = clamp(0.54 + 0.45 * dot(n, [-0.5, 0.7, 0.6]));
    let col = state.texture
      ? (model[a].color ?? (model[a].color = textures[0](model[a].uv)))
      : [210, 210, 215];
    ctx.beginPath();
    for (let i of [a, b, c]) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = ctx.strokeStyle =
      "rgb(" + col.map((t) => Math.round(t * v)).join(",") + ")";
    ctx.lineWidth = 0.5;
    ctx.fill();
    ctx.stroke();
  }
}
function portraits() {
  for (let button of document.querySelectorAll("[data-sex]")) {
    state.sex = +button.dataset.sex;
    state.texture = false;
    upload();
    camera.yaw = -0.36;
    W = 360;
    H = 300;
    scale = 840;
    ox = 180;
    oy = scale * (state.sex ? 1.99 : 1.92);
    paint(true);
    let c = button.querySelector("canvas");
    c.width = W;
    c.height = H;
    c.getContext("2d").drawImage($("scene"), 0, 0, W, H);
  }
  state.sex = 0;
  state.texture = true;
  camera.yaw = 0;
}
let scene = $("scene");
