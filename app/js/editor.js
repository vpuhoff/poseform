let currentPart = regions.find((r) => r.id === "head"),
  activeSide = "L",
  rows = [],
  manualOpen = false,
  tracked = null;
let group;
for (let part of regions) {
  if (group?.label !== part.group) {
    group = document.createElement("optgroup");
    group.label = part.group;
    $("partChoice").append(group);
  }
  group.append(new Option(part.title, part.id));
}
$("partChoice").value = currentPart.id;
const selectedSides = () =>
  currentPart.paired
    ? activeSide === "both"
      ? ["L", "R"]
      : [activeSide]
    : [""];
function changeMode(manual) {
  manualOpen = manual;
  $("config").classList.toggle("editing", manual);
  $("manualPanel").hidden = !manual;
  $("capturePanel").hidden = $("applyArea").hidden = manual;
  $("captureMode").setAttribute("aria-pressed", !manual);
  $("manualMode").setAttribute("aria-pressed", manual);
  $("config").scrollTop = 0;
  if (manual) drawPanel();
  else if (tracked) {
    tracked = null;
    $("frame").click();
  }
}
$("captureMode").onclick = () => changeMode(false);
$("manualMode").onclick = $("openEditor").onclick = () => changeMode(true);
$("partChoice").onchange = (e) => {
  currentPart = regions.find((p) => p.id === e.target.value);
  drawPanel();
  if (tracked) focusPart();
};
for (let b of $("sideChoice").querySelectorAll("button"))
  b.onclick = () => {
    activeSide = b.dataset.side;
    drawPanel();
    if (tracked) focusPart();
  };
function drawPanel() {
  let sides = selectedSides(),
    fields = currentPart.configs[sides[0]];
  $("sideChoice").hidden = !currentPart.paired;
  for (let b of $("sideChoice").querySelectorAll("button"))
    b.setAttribute("aria-pressed", b.dataset.side === activeSide);
  $("assist").textContent = currentPart.paired
    ? activeSide === "both"
      ? "Правки применяются к обеим сторонам. Разные значения обозначены прочерком."
      : "Стороны указаны относительно модели."
    : "Повороты и смещения добавляются к исходной позе.";
  $("fine").replaceChildren();
  rows = [];
  for (let [i, field] of fields.entries()) {
    const { min, max, label, unit, key } = field,
      keys = sides.map((s) => currentPart.configs[s][i].id);
    const row = document.createElement("div");
    row.className = "fineRow" + (key === "weight" ? " influence" : "");
    const uid = "adjust" + i;
    row.innerHTML =
      '<div class="fineLabel"><label for="' +
      uid +
      '">' +
      label +
      '</label><div class="exact"><input type="number" inputmode="numeric" min="' +
      min +
      '" max="' +
      max +
      '" step="1" aria-label="' +
      label +
      ', точное значение" placeholder="—"><span>' +
      unit +
      '</span></div><button title="Сбросить — ' +
      label +
      '">' +
      icon("RotateCcw") +
      '</button></div><input id="' +
      uid +
      '" type="range" min="' +
      min +
      '" max="' +
      max +
      '" step="1">';
    let range = row.querySelector("input[type=range]"),
      num = row.querySelector("input[type=number]"),
      reset = row.querySelector("button");
    function set(n, commit) {
      for (let k of keys) state[k] = clamp(Math.round(n), min, max);
      render();
      if (commit) record();
    }
    range.oninput = () => set(+range.value, false);
    range.onchange = record;
    reset.onclick = range.ondblclick = () => set(defaults[keys[0]], true);
    num.onfocus = () => num.select();
    num.onkeydown = (e) => {
      if (e.key === "Escape") {
        num.value = state[keys[0]];
        num.blur();
      }
      if (e.key === "Enter") num.blur();
      if (e.ctrlKey || e.metaKey) e.stopPropagation();
    };
    num.onblur = () => {
      if (num.value !== "" && Number.isFinite(num.valueAsNumber))
        set(num.valueAsNumber, true);
      updatePanel();
    };
    $("fine").append(row);
    rows.push({ row, range, num, keys, min, max, unit, reset });
  }
  updatePanel();
}
function updatePanel() {
  if (!manualOpen) return;
  let dirty = false;
  for (let { row, range, num, keys, min, max, unit, reset } of rows) {
    let v = state[keys[0]],
      mixed = keys.some((k) => state[k] !== v),
      changed = keys.some((k) => state[k] !== defaults[k]);
    dirty ||= changed;
    reset.disabled = !changed;
    range.value = v;
    range.setAttribute("aria-valuetext", mixed ? "Разные значения" : v + unit);
    let zero = (100 * (defaults[keys[0]] - min)) / (max - min),
      pos = (100 * (v - min)) / (max - min);
    range.style.setProperty("--lo", Math.min(zero, pos) + "%");
    range.style.setProperty("--hi", Math.max(zero, pos) + "%");
    range.style.setProperty("--zero", zero + "%");
    row.classList.toggle("changed", changed);
    if (document.activeElement !== num) num.value = mixed ? "" : v;
  }
  $("partReset").disabled = !dirty;
  $("clearManual").disabled = !Object.keys(offsetDefaults).some(
    (k) => state[k] !== defaults[k],
  );
  for (let opt of $("partChoice").options) {
    let p = regions.find((r) => r.id === opt.value);
    let changed = Object.values(p.configs)
      .flat()
      .some((k) => state[k.id] !== defaults[k.id]);
    let label = p.title + (changed ? " •" : "");
    if (opt.textContent !== label) opt.textContent = label;
  }
}
$("partReset").onclick = () =>
  edit(
    Object.fromEntries(
      rows.flatMap((row) => row.keys.map((k) => [k, defaults[k]])),
    ),
  );
$("clearManual").onclick = () => edit(offsetDefaults);
function focusPart() {
  if (!drawData) return;
  let n = currentPart,
    a = selectedSides();
  let anchors = a.map((s) => (s ? s + "_" : "") + n.anchor);
  let close = n.group === "Пальцы" || n.group === faceGroup;
  let z = close
    ? 6
    : n.id === "root"
      ? 1
      : ["head", "neck", "palm", "foot", "toes"].includes(n.id)
        ? 4
        : 2;
  if (a.length > 1 && n.group !== faceGroup) z = 1.32;
  tracked = { anchors, close };
  camera.dx = camera.dy = 0;
  zoom(z);
}
$("focusPart").onclick = () => {
  if (tracked) {
    tracked = null;
    $("frame").click();
  } else focusPart();
};
function trackPart() {
  if (!tracked) return;
  const { anchors } = tracked;
  let centre = mul(
    anchors.reduce((v, n) => add(v, B[n].pos), [0, 0, 0]),
    1 / anchors.length,
  );
  let [x, y] = project(sub(centre, [0, ground, 0]));
  ox += W / 2 - x;
  oy += H / 2 - y - 10;
}
function stopTracking() {
  if (!tracked) return;
  camera.dx = ox - W * 0.5 + centerX * scale * C[0];
  camera.dy =
    oy -
    H * 0.5 +
    6 -
    scale * (centerY * Math.cos(camera.pitch) + centerX * U[0]);
  tracked = null;
}
$("frame").addEventListener("click", () => {
  if (tracked) {
    tracked = null;
    paint();
  }
});
scene.addEventListener("dblclick", () => {
  if (tracked) {
    tracked = null;
    paint();
  }
});
scene.addEventListener("pointerdown", (e) => {
  if (e.shiftKey || e.button > 0) stopTracking();
});
scene.addEventListener("wheel", stopTracking, { capture: true });
$("focusPart").title = "Приблизить часть тела или вернуться к общему виду";
