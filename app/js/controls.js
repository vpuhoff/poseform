// Poses are stored as absolute orientations in the model's bind frame.
// Convert to local rotations before applying artistic corrections.
const regions = [],
  jointMap = {},
  offsetDefaults = {},
  RAD = Math.PI / 180;
const control = (key, label, min, max, unit = "°") => ({
  key,
  label,
  min,
  max,
  unit,
});
const angle = (key, label, n) => control(key, label, -n, n);
const percent = (key, label) => control(key, label, -100, 100, "%");
const axes = (x, y, z) => [
  angle("x", "Вперёд / назад", x),
  angle("y", "Поворот", y),
  angle("z", "Наклон вбок", z),
];
function region(group, id, title, anchor, paired, controls, influence = false) {
  let configs = {};
  for (let side of paired ? ["L", "R"] : [""]) {
    let prefix = id + "_" + side + "_",
      fields = controls.map((k) => ({ ...k, id: prefix + k.key }));
    if (influence)
      fields.unshift({
        ...control("weight", "Влияние фото", 0, 100, "%"),
        id: prefix + "weight",
      });
    for (let f of fields) offsetDefaults[f.id] = f.key === "weight" ? 100 : 0;
    configs[side] = fields;
  }
  regions.push({ group, id, title, anchor, paired, configs });
}
const centre = "Корпус и голова",
  arms = "Руки и кисти",
  legs = "Ноги и стопы",
  faceGroup = "Лицо";
region(centre, "root", "Всё тело", "ROOT_bind", false, [
  ...axes(180, 180, 180),
  control("height", "Над полом", 0, 150, " см"),
]);
region(centre, "hips", "Таз", "Pelvis", false, axes(65, 90, 55));
region(centre, "lower", "Поясница", "Spine0", false, axes(60, 65, 55), true);
region(centre, "middle", "Спина", "Spine1", false, axes(50, 60, 50), true);
region(
  centre,
  "chest",
  "Грудная клетка",
  "Spine2",
  false,
  axes(55, 70, 50),
  true,
);
region(centre, "neck", "Шея", "Neck", false, axes(55, 70, 50), true);
region(centre, "head", "Голова", "Head", false, axes(70, 110, 70), true);
region(arms, "collar", "Ключица", "Clavicle", true, [
  angle("lift", "Подъём плеча", 40),
  angle("forward", "Плечо вперёд", 40),
]);
region(
  arms,
  "arm",
  "Плечо",
  "UpperArm",
  true,
  [
    angle("lift", "Подъём в сторону", 180),
    angle("forward", "Вперёд / назад", 180),
    angle("roll", "Вращение плеча", 180),
  ],
  true,
);
region(
  arms,
  "elbow",
  "Локоть и предплечье",
  "Forearm",
  true,
  [
    angle("bend", "Сгиб локтя", 155),
    angle("swing", "Отклонение", 90),
    angle("twist", "Поворот предплечья", 180),
  ],
  true,
);
region(
  arms,
  "palm",
  "Запястье и кисть",
  "Hand",
  true,
  [
    angle("bend", "Сгиб запястья", 95),
    angle("side", "Отклонение кисти", 60),
    angle("twist", "Поворот ладони", 180),
    percent("curl", "Сжать пальцы"),
    angle("spread", "Развести пальцы", 30),
  ],
  true,
);
for (let [i, label] of [
  "Большой",
  "Указательный",
  "Средний",
  "Безымянный",
  "Мизинец",
].entries()) {
  let controls = [
    percent("curl", "Общий сгиб"),
    angle("spread", "Отведение", i === 0 ? 85 : 45),
    angle("twist", "Вращение", i === 0 ? 100 : 45),
    angle("base", "Первая фаланга", 100),
    angle("middle", "Вторая фаланга", 115),
    angle("tip", "Кончик пальца", 95),
  ];
  region(
    "Пальцы",
    digits[i],
    i === 4 ? label : label + " палец",
    digits[i] + "0",
    true,
    controls,
    true,
  );
}
region(
  legs,
  "thigh",
  "Бедро",
  "Thigh",
  true,
  [
    angle("lift", "Вперёд / назад", 155),
    angle("side", "Отведение бедра", 125),
    angle("twist", "Поворот бедра", 120),
  ],
  true,
);
region(
  legs,
  "knee",
  "Колено и голень",
  "Calf",
  true,
  [
    angle("bend", "Сгиб колена", 160),
    angle("side", "Отклонение", 35),
    angle("twist", "Поворот голени", 55),
  ],
  true,
);
region(
  legs,
  "foot",
  "Голеностоп и стопа",
  "Foot",
  true,
  [
    angle("flex", "Подъём носка", 90),
    angle("turn", "Разворот стопы", 110),
    angle("tilt", "Наклон стопы", 60),
  ],
  true,
);
region(legs, "toes", "Пальцы стопы", "Toe", true, [
  angle("flex", "Сгиб пальцев", 80),
  angle("tilt", "Наклон", 30),
]);
region(faceGroup, "look", "Взгляд", "Head", false, [
  angle("horizontal", "По горизонтали", 44),
  angle("vertical", "По вертикали", 34),
]);
region(
  faceGroup,
  "eye",
  "Глаза и веки",
  "Eye",
  true,
  [
    percent("close", "Закрыть глаз"),
    percent("squint", "Прищур"),
    angle("upper", "Верхнее веко", 24),
    angle("lower", "Нижнее веко", 14),
    angle("horizontal", "Взгляд в сторону", 40),
    angle("vertical", "Взгляд вверх", 32),
  ],
  true,
);
region(
  faceGroup,
  "brow",
  "Брови",
  "MidBrow",
  true,
  [
    percent("lift", "Высота брови"),
    percent("inner", "Внутренний край"),
    percent("middle", "Середина"),
    percent("outer", "Внешний край"),
    percent("knit", "Свести брови"),
  ],
  true,
);
region(
  faceGroup,
  "cheek",
  "Щёки и ноздри",
  "Cheek",
  true,
  [
    percent("height", "Поднять щёку"),
    percent("puff", "Надуть щёку"),
    percent("nostril", "Расширить ноздрю"),
    percent("flare", "Поднять ноздрю"),
  ],
  true,
);
region(faceGroup, "nose", "Нос", "CAS_NoseTip", false, [
  percent("tip", "Поднять кончик"),
  percent("side", "Сместить вбок"),
]);
region(
  faceGroup,
  "mouth",
  "Губы и улыбка",
  "UpLip",
  false,
  [
    percent("smile", "Улыбка"),
    percent("purse", "Вытянуть губы"),
    percent("width", "Ширина рта"),
    percent("upper", "Верхняя губа"),
    percent("lower", "Нижняя губа"),
    percent("side", "Сместить вбок"),
  ],
  true,
);
region(faceGroup, "corner", "Уголки губ", "Mouth", true, [
  percent("height", "Высота уголка"),
  percent("width", "Растянуть уголок"),
  percent("upper", "Поднять верхнюю губу"),
  percent("lower", "Опустить нижнюю губу"),
]);
region(
  faceGroup,
  "jaw",
  "Челюсть",
  "Jaw",
  false,
  [
    percent("open", "Открытие рта"),
    percent("side", "Сместить вбок"),
    percent("forward", "Выдвинуть вперёд"),
  ],
  true,
);
Object.assign(defaults, offsetDefaults);
Object.assign(state, offsetDefaults);
function localAdjust(rot, moves) {
  const keys = {},
    delta = {},
    strength = {};
  const cfg = (id, s = "") => keys[id + s] || {},
    inv = (q) => [-q[0], -q[1], -q[2], q[3]];
  for (let r of regions)
    for (let [side, fields] of Object.entries(r.configs)) {
      keys[r.id + side] = Object.fromEntries(
        fields.map((k) => [k.key, state[k.id]]),
      );
    }
  function tilt(b, ...qs) {
    delta[b] = qs.reduce((a, q) => turn(a, q), I);
  }
  function link(b, c) {
    if (c.weight !== undefined) strength[b] = c.weight / 100;
  }
  function move(b, x, y, z) {
    moves[b] = add(moves[b] || [0, 0, 0], [x, y, z]);
  }
  const ax = (v, n) => (n ? axis(v, n * RAD) : I);
  for (let [name, id] of Object.entries({
    ROOT_bind: "root",
    Pelvis: "hips",
    Spine0: "lower",
    Spine1: "middle",
    Spine2: "chest",
    Neck: "neck",
    Head: "head",
  })) {
    let c = cfg(id);
    link(name, c);
    tilt(name, ax(Y, c.y), ax(Z, c.z), ax(X, c.x));
  }
  let jaw = cfg("jaw"),
    mouth = cfg("mouth"),
    look = cfg("look"),
    nose = cfg("nose");
  tilt("Jaw", ax(X, jaw.open * 0.26));
  move("Jaw", jaw.side * 0.00012, 0, jaw.forward * 0.00012);
  move("CAS_NoseTip", nose.side * 0.00005, nose.tip * 0.00006, 0);
  for (let b of ["CAS_UpperMouthArea", "CAS_LowerMouthArea"])
    move(b, mouth.side * 0.00009, 0, mouth.purse * 0.00006);
  move("UpLip", 0, mouth.upper * 0.00007, mouth.purse * 0.00004);
  move("LoLip", 0, -mouth.lower * 0.00008, mouth.purse * 0.00004);
  for (let side of ["L", "R"]) {
    let s = side === "L" ? 1 : -1,
      p = side + "_",
      get = (id) => cfg(id, side);
    let collar = get("collar"),
      arm = get("arm"),
      elbow = get("elbow"),
      palm = get("palm"),
      thigh = get("thigh"),
      knee = get("knee"),
      foot = get("foot"),
      toes = get("toes");
    let vec = (a, b) => unit(sub(B[p + b].rest, B[p + a].rest));
    let upper = vec("UpperArm", "Forearm"),
      fore = vec("Forearm", "Hand"),
      hand = vec("Hand", "Mid0"),
      across = vec("Pinky0", "Index0");
    let bend = unit(cross(fore, Z)),
      normal = mul(unit(cross(hand, across)), s);
    for (let [name, c] of Object.entries({
      UpperArm: arm,
      Forearm: elbow,
      ForearmTwist: elbow,
      Hand: palm,
      Thigh: thigh,
      Calf: knee,
      Foot: foot,
    }))
      link(p + name, c);
    tilt(p + "Clavicle", ax(Z, s * collar.lift), ax(Y, -s * collar.forward));
    tilt(
      p + "UpperArm",
      ax(Z, s * arm.lift),
      ax(cross(upper, Z), arm.forward),
      ax(upper, s * arm.roll),
    );
    tilt(
      p + "Forearm",
      ax(bend, elbow.bend),
      ax(Z, s * elbow.swing),
      ax(fore, s * elbow.twist),
    );
    tilt(
      p + "Hand",
      ax(across, -s * palm.bend),
      ax(normal, s * palm.side),
      ax(hand, s * palm.twist),
    );
    for (let [i, name] of digits.entries()) {
      let f = get(name),
        v = vec(name + "0", name + "1"),
        curl = (f.curl + palm.curl * (i ? 1 : 0.62)) * 0.01;
      let flex = i ? mul(across, -s) : unit(cross(v, mul(hand, 0.9)));
      for (let [j, key] of ["base", "middle", "tip"].entries()) {
        let b = p + name + j;
        link(b, f);
        let amount = f[key] + curl * (i ? [68, 92, 68] : [32, 56, 58])[j];
        tilt(
          b,
          ax(normal, j ? 0 : s * (f.spread + palm.spread * (2.25 - i) * 0.63)),
          ax(v, j ? 0 : s * f.twist),
          ax(flex, clamp(amount, -115, 130)),
        );
      }
    }
    tilt(
      p + "Thigh",
      ax(Z, s * thigh.side),
      ax(X, -thigh.lift),
      ax(Y, s * thigh.twist),
    );
    tilt(
      p + "Calf",
      ax(X, knee.bend),
      ax(Z, s * knee.side),
      ax(Y, s * knee.twist),
    );
    tilt(
      p + "Foot",
      ax(Y, s * foot.turn),
      ax(X, -foot.flex),
      ax(Z, s * foot.tilt),
    );
    tilt(p + "Toe", ax(X, -toes.flex), ax(Z, s * toes.tilt));
    let eye = get("eye"),
      brow = get("brow"),
      corner = get("corner"),
      cheek = get("cheek");
    tilt(
      p + "Eye",
      ax(Y, look.horizontal + s * eye.horizontal),
      ax(X, -look.vertical - eye.vertical),
    );
    tilt(
      p + "UpLid",
      ax(X, eye.upper + eye.close * 0.218 + eye.squint * 0.045),
    );
    tilt(
      p + "LoLid",
      ax(X, -eye.lower - eye.close * 0.074 - eye.squint * 0.06),
    );
    move(p + "Squint", 0, eye.squint * 0.00005, 0);
    for (let [r, k] of [
      ["In", "inner"],
      ["Mid", "middle"],
      ["Out", "outer"],
    ])
      move(
        p + r + "Brow",
        -s * brow.knit * (r === "In" ? 0.00006 : 0.000025),
        (brow.lift + brow[k]) * 0.000085,
        0,
      );
    move(
      p + "Cheek",
      0,
      cheek.height * 0.00007 + mouth.smile * 0.00003,
      cheek.puff * 0.000085,
    );
    move(
      "CAS_" + p + "Nostril",
      s * cheek.nostril * 0.00005,
      cheek.flare * 0.00004,
      0,
    );
    move(
      p + "Mouth",
      s *
        (mouth.width + corner.width - mouth.purse + mouth.smile * 0.48) *
        0.000095,
      (mouth.smile + corner.height) * 0.000105,
      0,
    );
    move(p + "UpLip", 0, (mouth.upper + corner.upper) * 0.00006, 0);
    move(p + "LoLip", 0, -(mouth.lower + corner.lower) * 0.00006, 0);
  }
  // Apply the inherited rotation exactly once. All offsets are relative to the transferred pose.
  for (let b of rig) {
    let par = rig[b.parent],
      base = rot[b.name] || par?.base || I;
    b.base = base;
    let local = par ? turn(inv(par.base), base) : base;
    if (strength[b.name] !== undefined)
      local = blend(I, local, strength[b.name]);
    rot[b.name] = unit(
      turn(par ? rot[par.name] : I, turn(local, delta[b.name] || I)),
    );
  }
}
