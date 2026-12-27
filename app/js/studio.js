function icon(k) {
  return (
    '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
    icons[k]
      .map(
        ([tag, attrs]) =>
          "<" +
          tag +
          " " +
          Object.entries(attrs)
            .map(([a, b]) => a + '="' + b + '"')
            .join(" ") +
          "/>",
      )
      .join("") +
    "</svg>"
  );
}
const sliders = [
  ["body", "PersonStanding", "Тело"],
  ["hands", "Hand", "Кисти и пальцы"],
  ["face", "ScanFace", "Мимика"],
];

for (let [k, i, l] of sliders)
  $("sliders").insertAdjacentHTML(
    "beforeend",
    '<div><label class="row" for="' +
      k +
      '"><span data-ic="' +
      i +
      '"></span>' +
      l +
      '<output id="' +
      k +
      'Out"></output></label><input type="range" min="0" max="100" id="' +
      k +
      '"></div>',
  );
document
  .querySelectorAll("[data-ic]")
  .forEach((el) => el.insertAdjacentHTML("afterbegin", icon(el.dataset.ic)));
let timer;
function toast(msg) {
  $("toast").hidden = false;
  $("toast").textContent = msg;
  clearTimeout(timer);
  timer = setTimeout(() => ($("toast").hidden = true), 3200);
}
let stack = [],
  cursor = -1;
function record() {
  let s = JSON.stringify({ state, pose });
  if (stack[cursor] !== s) {
    stack.splice(++cursor);
    stack.push(s);
    if (stack.length > 50) {
      stack.shift();
      cursor--;
    }
  }
  historyButtons();
}
function historyButtons() {
  $("undo").disabled = cursor <= 0;
  $("redo").disabled = cursor >= stack.length - 1;
}
function restore(delta) {
  if (!stack[cursor + delta]) return;
  cursor += delta;
  let prev = JSON.parse(stack[cursor]);
  Object.assign(state, prev.state);
  pose = prev.pose;
  render();
  historyButtons();
}
function render() {
  for (let [k] of sliders) {
    $(k).value = state[k];
    $(k + "Out").textContent = state[k] + "%";
    $(k).style.setProperty(
      "--value",
      ((state[k] - Number($(k).min)) * 100) / (100 - Number($(k).min)) + "%",
    );
  }
  for (let k of ["mirror", "texture", "bones"]) $(k).checked = state[k];
  document.querySelectorAll("[data-sex]").forEach((b) => {
    let on = state.sex === +b.dataset.sex;
    b.classList.toggle("chosen", on);
    b.setAttribute("aria-pressed", on);
  });
  if (typeof updatePanel === "function") updatePanel();
  if (!rig || !drawData) return;
  upload();
  paint();
}
function edit(changes) {
  Object.assign(state, changes);
  render();
  record();
}
for (let [k] of sliders) {
  $(k).oninput = (e) => {
    state[k] = +e.target.value;
    render();
  };
  $(k).onchange = record;
}
for (let k of ["mirror", "texture", "bones"])
  $(k).onchange = (e) => edit({ [k]: e.target.checked });
document
  .querySelectorAll("[data-sex]")
  .forEach((b) => (b.onclick = () => edit({ sex: +b.dataset.sex })));
$("undo").onclick = () => restore(-1);
$("redo").onclick = () => restore(1);
$("reset").onclick = () => edit({ ...defaults, sex: state.sex });
$("transfer").onclick = () => {
  if (!refData) return;
  pose = structuredClone(refData);
  render();
  record();
  toast("Поза перенесена");
};
$("upload").onclick = () => $("file").click();
$("file").onchange = (e) => {
  pick(e.target.files[0]);
  e.target.value = "";
};
window.ondragover = (e) => {
  e.preventDefault();
  $("drop").classList.add("drag");
};
window.ondragleave = (e) => {
  if (!e.relatedTarget) $("drop").classList.remove("drag");
};
window.ondrop = (e) => {
  e.preventDefault();
  $("drop").classList.remove("drag");
  pick(e.dataTransfer.files[0]);
};
window.onpaste = (e) => {
  if (e.clipboardData.files.length) pick(e.clipboardData.files[0]);
};
$("points").onchange = marks;
const demoSrc = $("ref").src;
$("demo").onclick = () => {
  job++;
  $("ref").src = demoSrc;
  $("badge").textContent = "Пример";
  $("demo").hidden = true;
  feedback("");
  $("busy").hidden = true;
  $("transfer").disabled = false;
  refData = structuredClone(demoData);
  pose = structuredClone(refData);
  render();
  record();
  marks();
};
$("ref").onload = marks;
function expand(button, key) {
  let yes = document.body.classList.toggle(key);
  $(button).innerHTML = icon(yes ? "Minimize" : "Maximize");
  $(button).title = yes ? "Свернуть" : "Развернуть";
  marks();
  if (drawData) paint();
}
$("full").onclick = () => expand("full", "isolate");
$("expand").onclick = () => expand("expand", "large");
function zoom(n) {
  camera.zoom = clamp(n, 0.35, 7);
  $("zoom").textContent = Math.round(camera.zoom * 100) + "%";
  paint();
}
$("plus").onclick = () => zoom(camera.zoom * 1.2);
$("minus").onclick = () => zoom(camera.zoom / 1.2);
$("zoom").onclick = () => zoom(1);
$("frame").onclick = () => {
  Object.assign(camera, { yaw: 0, pitch: 0.025, dx: 0, dy: 0 });
  $("vname").textContent = "Спереди";
  zoom(1);
};
$("grid").onclick = () => {
  $("grid").classList.toggle("active", (camera.grid = !camera.grid));
  paint();
};
$("vbutton").onclick = () => ($("views").hidden = !$("views").hidden);
for (let [label, yaw] of [
  ["Спереди", 0],
  ["Слева", -1.571],
  ["Справа", 1.571],
  ["Сзади", Math.PI],
  ["Три четверти", 0.72],
]) {
  let btn = document.createElement("button");
  btn.textContent = label;
  $("views").append(btn);
  btn.onclick = () => {
    camera.yaw = yaw;
    camera.pitch = 0.025;
    $("vname").textContent = label;
    $("views").hidden = true;
    paint();
  };
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".viewtools")) $("views").hidden = true;
});
let pointers = new Map();
scene.oncontextmenu = (e) => e.preventDefault();
scene.onpointerdown = (e) => {
  scene.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, [e.clientX, e.clientY]);
};
scene.onlostpointercapture =
  scene.onpointercancel =
  scene.onpointerup =
    (e) => pointers.delete(e.pointerId);
scene.onpointermove = (e) => {
  let id = e.pointerId,
    old = pointers.get(id);
  if (!old || !drawData) return;
  let cur = [e.clientX, e.clientY],
    [x, y] = sub(cur, old);
  pointers.set(id, cur);
  if (pointers.size > 1) {
    let other = [...pointers.entries()].find(([k]) => k !== id)[1];
    zoom(
      (camera.zoom * Math.hypot(...sub(cur, other))) /
        Math.max(1, Math.hypot(...sub(old, other))),
    );
    return;
  }
  if (e.buttons > 1 || e.shiftKey) {
    camera.dx += x;
    camera.dy += y;
  } else {
    camera.yaw -= x * 0.009;
    camera.pitch = clamp(camera.pitch + y * 0.007, -1.5, 1.5);
    $("vname").textContent = "Свободный";
  }
  paint();
};
scene.ondblclick = $("frame").onclick;
scene.onwheel = (e) => {
  e.preventDefault();
  let factor =
    clamp(camera.zoom * Math.exp(-e.deltaY * 0.0014), 0.35, 7) / camera.zoom;
  camera.dx += (1 - factor) * (e.offsetX - W / 2 - camera.dx);
  camera.dy += (1 - factor) * (e.offsetY - H / 2 - camera.dy);
  zoom(camera.zoom * factor);
};
document.onkeydown = (e) => {
  if (e.key === "Escape") {
    if (document.body.classList.contains("large")) $("expand").click();
    if (document.body.classList.contains("isolate")) $("full").click();
    $("views").hidden = true;
  }
  if ((e.ctrlKey || e.metaKey) && ["KeyZ", "KeyY"].includes(e.code)) {
    e.preventDefault();
    restore(e.shiftKey || e.code === "KeyY" ? 1 : -1);
  }
};
function dialog(title, html) {
  $("title").textContent = title;
  $("contents").innerHTML = html;
  $("modal").showModal();
}
$("close").onclick = () => $("modal").close();
$("help").onclick = () =>
  dialog(
    "Как перенести позу",
    "<p>Загрузите фото одного человека или вставьте его из буфера обмена. Лучше всего видны фигура целиком, открытые кисти и лицо.</p><p>Для распознавания браузер загружает модели MediaPipe. Само фото остаётся на устройстве. Глубина и скрытые суставы определяются приблизительно.</p><p>Включите «Ключевые точки», чтобы поправить их мышью. Выберите модель и нажмите «Перенести позу». Ползунки меняют силу переноса.</p><p>На вкладке «Вручную» выберите часть тела. Стороны указаны относительно модели. Ползунок «Влияние фото» меняет вклад исходной позы. Остальные регуляторы добавляют поправку даже при нулевом влиянии. Для точного ввода нажмите на число. Двойной щелчок по ползунку сбрасывает его.</p><p>Вращайте модель мышью, приближайте колёсиком. Для перемещения зажмите Shift или правую кнопку. Двойной щелчок вернёт исходный ракурс.</p><p>Мужской вариант использует изменённые пропорции сетки ReginaGeorge. Поза в примере выставлена вручную.</p>",
  );
function save(blob, name) {
  let a = document.createElement("a");
  a.download = "Poseform." + name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
async function glb() {
  let g = {
      asset: { version: "2.0", generator: "Poseform" },
      scene: 0,
      scenes: [{ nodes: [0, 1] }],
      nodes: [{ mesh: 0, skin: 0 }],
      meshes: [],
      skins: [],
      accessors: [],
      bufferViews: [],
      materials: [
        {
          doubleSided: true,
          alphaMode: "MASK",
          alphaCutoff: 0.32,
          pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.78 },
        },
      ],
    },
    chunks = [],
    size = 0;
  function block(a) {
    let offset = size;
    chunks.push(a);
    size += a.byteLength;
    if (size % 4) {
      let pad = 4 - (size % 4);
      chunks.push(new Uint8Array(pad));
      size += pad;
    }
    return (
      g.bufferViews.push({
        buffer: 0,
        byteOffset: offset,
        byteLength: a.byteLength,
      }) - 1
    );
  }
  function accessor(data, n, extra = {}) {
    return (
      g.accessors.push({
        bufferView: block(data),
        componentType: data instanceof Float32Array ? 5126 : 5123,
        count: data.length / n,
        type: n === 16 ? "MAT4" : n === 1 ? "SCALAR" : "VEC" + n,
        ...extra,
      }) - 1
    );
  }
  let att = {},
    mins = [Infinity, Infinity, Infinity],
    maxs = mins.map((x) => -x);
  for (let { v } of model)
    for (let i = 0; i < 3; i++) {
      mins[i] = Math.min(mins[i], v[i]);
      maxs[i] = Math.max(maxs[i], v[i]);
    }
  att.POSITION = accessor(new Float32Array(model.flatMap((x) => x.v)), 3, {
    min: mins,
    max: maxs,
  });
  att.NORMAL = accessor(new Float32Array(model.flatMap((x) => unit(x.n))), 3);
  att.TEXCOORD_0 = accessor(new Float32Array(model.flatMap((x) => x.uv)), 2);
  att.JOINTS_0 = accessor(
    new Uint16Array(
      model.flatMap((x) => [0, 2, 4, 6].map((i) => x.skin[i] || 0)),
    ),
    4,
  );
  att.WEIGHTS_0 = accessor(
    new Float32Array(
      model.flatMap((x) => {
        let w = [1, 3, 5, 7].map((i) => x.skin[i] || 0);
        return mul(w, 1 / (w.reduce((a, b) => a + b, 0) || 1));
      }),
    ),
    4,
  );
  g.meshes.push({
    primitives: [
      { attributes: att, indices: accessor(indices, 1), material: 0 },
    ],
  });
  for (let [i, b] of rig.entries()) {
    let p = rig[b.parent],
      inv = p ? [-p.q[0], -p.q[1], -p.q[2], p.q[3]] : I;
    g.nodes.push({
      name: "b__" + b.name + "__",
      translation: p
        ? rotate(inv, sub(b.pos, p.pos))
        : sub(b.pos, [0, ground, 0]),
      rotation: turn(inv, b.q),
    });
    if (p) (g.nodes[b.parent + 1].children ??= []).push(i + 1);
  }
  g.skins.push({
    joints: rig.map((_, i) => i + 1),
    skeleton: 1,
    inverseBindMatrices: accessor(
      new Float32Array(
        rig.flatMap((b) => [
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          ...mul(b.rest, -1),
          1,
        ]),
      ),
      16,
    ),
  });
  if (state.texture) {
    let bytes = await (await fetch(files[0])).arrayBuffer();
    g.images = [{ bufferView: block(bytes), mimeType: "image/png" }];
    g.textures = [{ source: 0 }];
    g.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
  }
  g.buffers = [{ byteLength: size }];
  let json = JSON.stringify(g);
  json += " ".repeat((4 - (json.length % 4)) % 4);
  save(
    new Blob(
      [
        new Uint32Array([
          0x46546c67,
          2,
          28 + json.length + size,
          json.length,
          0x4e4f534a,
        ]),
        json,
        new Uint32Array([size, 0x004e4942]),
        ...chunks,
      ],
      { type: "model/gltf-binary" },
    ),
    "glb",
  );
}
$("export").onclick = () => {
  dialog(
    "Экспорт",
    Object.entries({
      glb: ["FileBox", "3D-модель со скелетом · GLB"],
      png: ["Image", "Вид с прозрачным фоном · PNG"],
      json: ["FileJson", "Поза и кости · JSON"],
    })
      .map(
        ([k, [i, l]]) =>
          '<button class="wide secondary" id="' +
          k +
          '">' +
          icon(i) +
          l +
          "</button>",
      )
      .join(""),
  );
  $("glb").onclick = () => {
    $("modal").close();
    glb().catch(() => toast("Не удалось сохранить GLB"));
  };
  $("png").onclick = () => {
    $("modal").close();
    paint();
    scene.toBlob((b) => save(b, "png"));
  };
  $("json").onclick = () => {
    $("modal").close();
    save(
      new Blob(
        [
          JSON.stringify(
            {
              state,
              pose,
              axes: "Y up, Z forward",
              bones: rig.map((b) => ({
                name: b.name,
                parent: b.parent,
                position: sub(b.pos, [0, ground, 0]),
                rotation: b.q,
              })),
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      ),
      "json",
    );
  };
};
async function init() {
  $("export").disabled = $("transfer").disabled = true;
  render();
  await Promise.all([loadModel(), renderer()]);
  portraits();
  pose = structuredClone(demoData);
  refData = structuredClone(demoData);
  render();
  record();
  $("load").hidden = true;
  $("export").disabled = $("transfer").disabled = false;
  new ResizeObserver(() => {
    paint();
    marks();
  }).observe($("view"));
}
init().catch((e) => {
  console.error(e);
  $("load").textContent = "Ошибка загрузки 3D-модели. Обновите страницу.";
});
