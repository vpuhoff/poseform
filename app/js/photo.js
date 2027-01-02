let vision,
  taskCache = {},
  job = 0;
const base = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
async function detector(which) {
  if (taskCache[which]) return taskCache[which];
  vision ??= import(base + "/vision_bundle.mjs")
    .then(async (v) => [
      v,
      await v.FilesetResolver.forVisionTasks(base + "/wasm"),
    ])
    .catch((e) => {
      vision = null;
      throw e;
    });
  let [v, fs] = await vision;
  let model = which.toLowerCase() + "_landmarker",
    file = model + (which === "Pose" ? "_full" : "");
  return (taskCache[which] = await v[which + "Landmarker"].createFromOptions(
    fs,
    {
      baseOptions: {
        modelAssetPath:
          "https://storage.googleapis.com/mediapipe-models/" +
          model +
          "/" +
          file +
          "/float16/1/" +
          file +
          ".task",
      },
      runningMode: "IMAGE",
      ...(which === "Face"
        ? { outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true, minFaceDetectionConfidence: 0.35 }
        : which === "Hand"
          ? { numHands: 2, minHandDetectionConfidence: 0.32 }
          : { minPoseDetectionConfidence: 0.35 }),
    },
  ));
}
/**
 * The turn of the head as the app keeps it, from the matrix of the face detector: columns are the axes of the head.
 * The matrix is measured from the middle of the picture, so a face near its edge seems turned: that part is taken out.
 */
function headFrom(m) {
  let fix = align(unit([m[12], m[13], m[14]]), [0, 0, -1]),
    [x, y, z] = [0, 4, 8].map((i) => rotate(fix, unit([m[i], m[i + 1], m[i + 2]])));
  return [Math.atan2(y[2], z[2]), Math.asin(clamp(-x[2], -1, 1)), Math.atan2(x[1], x[0])];
}
const xyz = (p) => [p.x, p.y, p.z],
  paths = [
    [15, 13, 11, 12, 14, 16],
    [11, 23, 24, 12],
    [23, 25, 27, 31],
    [24, 26, 28, 32],
    [15, 17, 19, 15, 21],
    [16, 18, 20, 16, 22],
  ];
/**
 * Drops the gaze if the eyes look apart: one up and the other down, or each to its own side. People cannot do
 * that, so it is an error of the detector, and the eyes then look straight ahead. Crossed eyes are possible.
 */
function steadyGaze(expr) {
  const at = (k) => expr["eyeLook" + k] || 0,
    height = (s) => at("Up" + s) - at("Down" + s),
    out = (s) => at("Out" + s) - at("In" + s);
  const apart =
    Math.abs(height("Left") - height("Right")) > 0.5 ||
    out("Left") + out("Right") > 0.6;
  return apart
    ? Object.fromEntries(
        Object.entries(expr).filter(([k]) => !k.startsWith("eyeLook")),
      )
    : expr;
}
function bounds() {
  let can = $("marks"),
    img = $("ref"),
    w = can.clientWidth,
    h = can.clientHeight,
    aspect = img.naturalWidth / img.naturalHeight || 2 / 3;
  let iw = Math.min(w, h * aspect),
    ih = iw / aspect;
  return [(w - iw) / 2, (h - ih) / 2, iw, ih];
}
function marks() {
  let c = $("marks"),
    r = 2,
    ctx = c.getContext("2d");
  c.width = c.clientWidth * r;
  c.height = c.clientHeight * r;
  ctx.scale(r, r);
  c.style.pointerEvents = $("points").checked ? "auto" : "none";
  if (!$("points").checked || !refData) return;
  let [x, y, w, h] = bounds(),
    xy = (a) => a && [x + w * a[0], y + h * a[1]],
    d = refData.points;
  for (let path of paths) {
    let pts = path.map((i) => xy(d[i])).filter(Boolean);
    if (pts.length) skeleton(ctx, pts, Math.max(3, w * 0.009));
  }
  for (let key of ["left", "right"])
    if (refData[key + "2"])
      for (let i = 0; i < 5; i++)
        skeleton(
          ctx,
          [0, 1, 2, 3, 4].map((n) => xy(refData[key + "2"][n ? i * 4 + n : 0])),
          1.8,
        );
  if (d[0]) skeleton(ctx, [xy(d[0])], 4);
}
let dragPoint;
$("marks").onpointerdown = (e) => {
  let [x, y, w, h] = bounds(),
    best = 17;
  if (!refData) return;
  for (let group of ["points", "left2", "right2"])
    for (let [i, a] of Object.entries(refData[group] || {})) {
      if (!a) continue;
      let dist = Math.hypot(x + w * a[0] - e.offsetX, y + h * a[1] - e.offsetY);
      if (dist < best) {
        dragPoint = [group, i];
        best = dist;
      }
    }
  if (dragPoint) $("marks").setPointerCapture(e.pointerId);
};
$("marks").onpointermove = (e) => {
  if (!dragPoint) return;
  let [x, y, w, h] = bounds(),
    [g, i] = dragPoint,
    pt = refData[g][i],
    nx = clamp((e.offsetX - x) / w),
    ny = clamp((e.offsetY - y) / h);
  if (g !== "points") {
    let hand = refData[g.slice(0, -1)][i];
    hand[0] += (nx - pt[0]) * refData.aspect;
    hand[1] += ny - pt[1];
  }
  pt[0] = nx;
  pt[1] = ny;
  if (refData.sample) {
    refData.sample = false;
    refData.aspect = 2 / 3;
  }
  if (g === "points" && i === "0" && refData.points[11] && refData.points[12]) {
    let a = refData.points[11],
      b = refData.points[12];
    refData.head = [
      0,
      0,
      clamp(
        Math.atan2(
          ((a[0] + b[0]) / 2 - nx) * refData.aspect,
          (a[1] + b[1]) / 2 - ny,
        ),
        -0.9,
        0.9,
      ),
    ];
  }
  marks();
};
$("marks").onlostpointercapture = $("marks").onpointerup = () => {
  dragPoint = null;
};
function feedback(msg) {
  $("feedback").hidden = !msg;
  $("feedback").textContent = msg;
}
async function analyze() {
  let id = ++job,
    img = $("ref");
  $("transfer").disabled = true;
  $("busy").hidden = false;
  feedback("");
  refData = null;
  marks();
  let result = { points: {}, aspect: img.naturalWidth / img.naturalHeight },
    found = [],
    failed = [];
  let cv = document.createElement("canvas"),
    ratio = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  cv.width = Math.round(img.naturalWidth * ratio);
  cv.height = Math.round(img.naturalHeight * ratio);
  cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
  for (let [type, label] of [
    ["Pose", "Тело"],
    ["Hand", "Кисти"],
    ["Face", "Мимика"],
  ]) {
    if (id !== job) return;
    $("stage").textContent = label + "…";
    try {
      let engine = await Promise.race([
        detector(type),
        new Promise((_, reject) => setTimeout(reject, 30000)),
      ]);
      if (id !== job) return;
      let r = engine.detect(cv),
        points = r.landmarks?.[0];
      if (type === "Pose" && points) {
        result.world = r.worldLandmarks[0].map(xyz);
        points.forEach((pt, i) => {
          if (
            (pt.visibility ?? 1) > 0.22 &&
            pt.x > -0.08 &&
            pt.y > -0.08 &&
            pt.x < 1.08 &&
            pt.y < 1.08
          )
            result.points[i] = xyz(pt);
        });
        if (result.points[11] && result.points[12]) found.push("тело");
        if (points[2] && points[5])
          result.head = [
            0,
            clamp(
              (points[0].x - (points[2].x + points[5].x) * 0.5) /
                (Math.abs(points[2].x - points[5].x) || 1),
              -1,
              1,
            ),
            Math.atan2(
              points[5].y - points[2].y,
              (points[2].x - points[5].x) * result.aspect,
            ),
          ];
      }
      if (type === "Hand" && points) {
        r.landmarks.forEach((pts, i) => {
          let delta = (k) =>
            result.points[k]
              ? Math.hypot(
                  (pts[0].x - result.points[k][0]) * result.aspect,
                  pts[0].y - result.points[k][1],
                )
              : Infinity;
          let side =
            delta(15) === delta(16)
              ? pts[0].x > 0.5
                ? "left"
                : "right"
              : delta(15) < delta(16)
                ? "left"
                : "right";
          if (result[side]) side = side === "left" ? "right" : "left";
          result[side] = r.worldLandmarks[i].map(xyz);
          result[side + "2"] = pts.map(xyz);
        });
        found.push("кисти (" + r.landmarks.length + ")");
      }
      if (type === "Face" && r.faceLandmarks?.length) {
        let pts = r.faceLandmarks[0],
          a = pts[33],
          b = pts[263],
          n = pts[1],
          dist = Math.max(0.005, Math.abs(b.x - a.x));
        result.expr = steadyGaze(
          Object.fromEntries(
            r.faceBlendshapes[0].categories.map((c) => [
              c.categoryName,
              c.score,
            ]),
          ),
        );
        result.face = pts.map(xyz);
        let matrix = r.facialTransformationMatrixes?.[0]?.data;
        // Proportions of the face tell its turn badly: a drawn face or a bowed head can be 50 degrees off.
        result.head = matrix ? headFrom(matrix) : [
          clamp(((n.y - a.y) / (pts[152].y - a.y) - 0.4) * 1.7, -0.65, 0.65),
          clamp(((n.x - (a.x + b.x) / 2) / dist) * 2.1, -1.22, 1.22),
          Math.atan2(a.y - b.y, (b.x - a.x) * result.aspect),
        ];
        result.points[0] = xyz(n);
        found.push("мимика");
      }
    } catch (e) {
      failed.push(label);
      console.warn(type, e);
    }
  }
  if (id !== job) return;
  $("busy").hidden = true;
  $("transfer").disabled = false;
  if (found.length) {
    refData = result;
    feedback(
      "Распознано — " +
        found.join(", ") +
        ". " +
        (failed.length ? "Недоступно — " + failed.join(", ") + ". " : "") +
        "Можно поправить точки и перенести позу.",
    );
  } else {
    refData = {
      points: structuredClone(demoData.points),
      aspect: result.aspect,
    };
    $("points").checked = true;
    feedback(
      (failed.length
        ? "Не удалось загрузить распознавание. Проверьте подключение к сети."
        : "Человек не найден.") +
        " Включён ручной режим. Перетащите точки шаблона на суставы и нажмите «Перенести позу».",
    );
  }
  marks();
}
async function pick(file) {
  if (!file) return;
  if (!/^image\/(jpeg|png|webp|avif)$/.test(file.type))
    return toast("Выберите JPG, PNG, WebP или AVIF");
  let src = URL.createObjectURL(file),
    img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(src);
    return toast("Не удалось открыть фото");
  }
  if ($("ref").src.startsWith("blob:")) URL.revokeObjectURL($("ref").src);
  $("ref").src = src;
  $("badge").hidden = false;
  $("badge").textContent = img.width + " × " + img.height;
  $("demo").hidden = false;
  await $("ref").decode();
  await analyze();
}
