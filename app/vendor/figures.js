/*
 * Exercise illustrations: animated stick figures drawn as SVG.
 *
 * A figure is defined by two poses (a = start, b = end) and the animation
 * loops a -> b -> a. Poses place the hip, the torso angle and IK targets for
 * the hands and feet; elbows and knees are solved with two-bone IK, so a pose
 * only needs a few numbers and the movement between poses stays natural.
 *
 * Coordinates: viewBox "0 -10 200 160", floor at y = 140, y grows downward.
 * Angles: degrees, 0 = up, 90 = right, 180 = down, 270 = left.
 * Side view faces right (supine = head left, prone = head right).
 * Front view faces the viewer; "hand"/"foot" are the screen-left limbs,
 * "hand2"/"foot2" default to a mirror image across the torso axis.
 * Target shorthand: ['s', dx, dy] = relative to the shoulder (centre),
 * ['h', dx, dy] = relative to the hip.
 */
(function () {
  "use strict";

  const GROUND = 140;
  const SQUASH = 0.9; // the drawn figure is 10% shorter than its geometry (floor and props keep their place)
  const L = { torso: 38, head: 12, headR: 7, upper: 22, fore: 20, thigh: 32, shin: 31, foot: 9, handSeg: 7, shoulderHalf: 13, hipHalf: 7 };
  const FIGURES = {};

  // ---------- geometry ----------

  function dir(a) {
    const r = (a * Math.PI) / 180;
    return [Math.sin(r), -Math.cos(r)];
  }
  function add(p, v, s) {
    const k = s === undefined ? 1 : s;
    return [p[0] + v[0] * k, p[1] + v[1] * k];
  }
  function angOf(v) {
    return (Math.atan2(v[0], -v[1]) * 180) / Math.PI;
  }
  function sub(p, q) {
    return [p[0] - q[0], p[1] - q[1]];
  }

  /**
   * Two-bone inverse kinematics.
   * @param {number[]} root joint the chain starts at (shoulder or hip)
   * @param {number[]} target where the chain should end (hand or ankle)
   * @param {number} l1 first bone length
   * @param {number} l2 second bone length
   * @param {number} bend +1 or -1: which side the middle joint folds to
   *   (+1 rotates clockwise on screen from the root->target line)
   * @returns {number[][]} [middle joint, end point]; the end is clamped to reach
   */
  function ik(root, target, l1, l2, bend) {
    let dx = target[0] - root[0];
    let dy = target[1] - root[1];
    let d = Math.hypot(dx, dy);
    const max = l1 + l2 - 0.01;
    const min = Math.abs(l1 - l2) + 0.5;
    if (d < 1e-6) { dx = 0; dy = min; d = min; }
    if (d > max) { dx *= max / d; dy *= max / d; d = max; }
    if (d < min) { dx *= min / d; dy *= min / d; d = min; }
    const base = Math.atan2(dy, dx);
    const cosA = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
    const A = Math.acos(Math.max(-1, Math.min(1, cosA)));
    const ang = base + bend * A;
    const mid = [root[0] + l1 * Math.cos(ang), root[1] + l1 * Math.sin(ang)];
    return [mid, [root[0] + dx, root[1] + dy]];
  }

  function resolve(pt, ref) {
    if (pt[0] === "s") return [ref.sh[0] + pt[1], ref.sh[1] + pt[2]];
    if (pt[0] === "h") return [ref.hip[0] + pt[1], ref.hip[1] + pt[2]];
    return pt;
  }

  /** Reflect point p across the line through origin o with unit direction d. */
  function mirror(p, o, d) {
    const v = sub(p, o);
    const along = v[0] * d[0] + v[1] * d[1];
    const proj = [d[0] * along, d[1] * along];
    const perp = sub(v, proj);
    return [o[0] + proj[0] - perp[0], o[1] + proj[1] - perp[1]];
  }

  // ---------- pose solving ----------

  function solveSide(p) {
    const hip = p.hip;
    const sh = add(hip, dir(p.t), L.torso);
    const head = add(sh, dir(p.t + (p.tilt || 0)), L.head);
    const ref = { hip, sh };
    const handT = resolve(p.hand || ["s", 2, 41], ref);
    const hand2T = resolve(p.hand2 || p.hand || ["s", 2, 41], ref);
    const footT = resolve(p.foot || [hip[0], GROUND - 3], ref);
    const foot2T = resolve(p.foot2 || p.foot || [hip[0], GROUND - 3], ref);
    const eb = p.eb === undefined ? 1 : p.eb;
    const kb = p.kb === undefined ? -1 : p.kb;
    const [el, wr] = ik(sh, handT, L.upper, L.fore, eb);
    const [el2, wr2] = ik(sh, hand2T, L.upper, L.fore, p.eb2 === undefined ? eb : p.eb2);
    const [kn, an] = ik(hip, footT, L.thigh, L.shin, kb);
    const [kn2, an2] = ik(hip, foot2T, L.thigh, L.shin, p.kb2 === undefined ? kb : p.kb2);
    const fa = p.fa === undefined ? angOf(sub(an, kn)) - 90 : p.fa;
    const fa2 = p.fa2 === undefined ? (p.fa === undefined ? angOf(sub(an2, kn2)) - 90 : p.fa) : p.fa2;
    return {
      view: "side", hip, sh, head,
      arm: [sh, el, wr], arm2: [sh, el2, wr2],
      leg: [hip, kn, an], leg2: [hip, kn2, an2],
      toe: add(an, dir(fa), L.foot), toe2: add(an2, dir(fa2), L.foot),
    };
  }

  function solveFront(p) {
    const hip = p.hip;
    const d = dir(p.t);
    const right = [Math.cos((p.t * Math.PI) / 180), Math.sin((p.t * Math.PI) / 180)];
    const shC = add(hip, d, L.torso);
    const head = add(shC, d, L.head);
    const shL = add(shC, right, -L.shoulderHalf);
    const shR = add(shC, right, L.shoulderHalf);
    const hipL = add(hip, right, -L.hipHalf);
    const hipR = add(hip, right, L.hipHalf);
    const ref = { hip, sh: shC };
    const handT = resolve(p.hand || ["s", -15, 42], ref);
    const footT = resolve(p.foot || [hip[0] - 8, GROUND - 3], ref);
    const hand2T = p.hand2 ? resolve(p.hand2, ref) : mirror(handT, hip, d);
    const foot2T = p.foot2 ? resolve(p.foot2, ref) : mirror(footT, hip, d);
    const [el, wr] = ik(shL, handT, L.upper, L.fore, p.eb === undefined ? 1 : p.eb);
    const [el2, wr2] = ik(shR, hand2T, L.upper, L.fore, p.eb2 === undefined ? -1 : p.eb2);
    const [kn, an] = ik(hipL, footT, L.thigh, L.shin, p.kb === undefined ? 1 : p.kb);
    const [kn2, an2] = ik(hipR, foot2T, L.thigh, L.shin, p.kb2 === undefined ? -1 : p.kb2);
    const footDir = [right[0] * 6, right[1] * 6];
    return {
      view: "front", hip, sh: shC, head, shL, shR, hipL, hipR,
      arm: [shL, el, wr], arm2: [shR, el2, wr2],
      leg: [hipL, kn, an], leg2: [hipR, kn2, an2],
      toe: sub(an, footDir), toe2: add(an2, footDir),
    };
  }

  function solve(fig, pose) {
    return fig.view === "front" ? solveFront(pose) : solveSide(pose);
  }

  // ---------- interpolation ----------

  function lerpVal(a, b, k) {
    if (typeof a === "number" && typeof b === "number") return a + (b - a) * k;
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a[0] === b[0]) {
      return a.map((v, i) => lerpVal(v, b[i], k));
    }
    return k < 0.5 ? a : b;
  }
  function lerpPose(a, b, k) {
    const out = {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    keys.forEach((key) => {
      const va = a[key] === undefined ? b[key] : a[key];
      const vb = b[key] === undefined ? a[key] : b[key];
      out[key] = lerpVal(va, vb, k);
    });
    return out;
  }
  function ease(x) {
    return x * x * (3 - 2 * x);
  }

  /** Pose at time t (seconds) for a figure, looping a -> b -> a. */
  function poseAt(fig, t) {
    if (!fig.b) return fig.a;
    const [ab, holdB, ba, holdA] = fig.timing || [1.2, 0.3, 1.2, 0.4];
    const total = ab + holdB + ba + holdA;
    let x = t % total;
    if (x < ab) return lerpPose(fig.a, fig.b, ease(x / ab));
    x -= ab;
    if (x < holdB) return fig.b;
    x -= holdB;
    if (x < ba) return lerpPose(fig.b, fig.a, ease(x / ba));
    return fig.a;
  }

  // ---------- drawing ----------

  const f1 = (n) => n.toFixed(1);
  const pts = (arr) => arr.map((p) => f1(p[0]) + "," + f1(p[1])).join(" ");
  const line = (p, q, cls) => `<line x1="${f1(p[0])}" y1="${f1(p[1])}" x2="${f1(q[0])}" y2="${f1(q[1])}" class="${cls}"/>`;
  const circle = (c, r, cls) => `<circle cx="${f1(c[0])}" cy="${f1(c[1])}" r="${r}" class="${cls}"/>`;

  function drawProp(pr) {
    const k = Object.keys(pr)[0];
    const v = pr[k];
    switch (k) {
      case "bench":
        return `<rect x="${v[0]}" y="${v[2]}" width="${v[1] - v[0]}" height="5" rx="2" class="fp-fill"/>` +
          line([v[0] + 6, v[2] + 5], [v[0] + 6, GROUND], "fp") + line([v[1] - 6, v[2] + 5], [v[1] - 6, GROUND], "fp");
      case "incline":
        return line([v[0], v[1]], [v[2], v[3]], "fp fp-thick");
      case "bar":
        return line([v[0] - 45, v[1]], [v[0] + 4, v[1]], "fp") + circle([v[0], v[1]], 3, "fp-fill");
      case "hbar":
        return line([v[0], v[2]], [v[1], v[2]], "fp fp-thick");
      case "step":
        return `<rect x="${v[0]}" y="${v[2]}" width="${v[1] - v[0]}" height="${GROUND - v[2]}" class="fp-fill"/>`;
      case "wall":
        return line([v, -10], [v, GROUND], "fp fp-thick");
      case "anchor":
        return circle(v, 4, "fp-anchor");
      case "rect":
        return `<rect x="${v[0]}" y="${v[1]}" width="${v[2]}" height="${v[3]}" rx="3" class="fp-fill"/>`;
      case "post":
        return line([v[0], v[2]], [v[1], v[2]], "fp fp-thick") + line([v[0] + 4, v[2]], [v[0] + 4, GROUND], "fp") + line([v[1] - 4, v[2]], [v[1] - 4, GROUND], "fp");
      case "line":
        return line([v[0], v[1]], [v[2], v[3]], "fp");
      default:
        throw new Error("unknown prop: " + k);
    }
  }

  function point(J, which, pose) {
    switch (which) {
      case "hand": return J.arm[2];
      case "hand2": return J.arm2[2];
      case "mid": return [(J.arm[2][0] + J.arm2[2][0]) / 2, (J.arm[2][1] + J.arm2[2][1]) / 2];
      case "hip": return J.hip;
      case "knee": return J.leg[1];
      case "foot": return J.leg[2];
      case "foot2": return J.leg2[2];
      case "toe": return J.toe;
      default:
        if (Array.isArray(which)) return which;
        throw new Error("unknown point: " + which + (pose ? "" : ""));
    }
  }

  function handTip(J, which, pose) {
    const arm = which === "hand2" ? J.arm2 : J.arm;
    const w = which === "hand2" ? pose.wrist2 : pose.wrist;
    if (w === undefined) return { tip: arm[2], fore: angOf(sub(arm[2], arm[1])) };
    return { tip: add(arm[2], dir(w), L.handSeg), fore: w };
  }

  function drawObject(o, J, pose) {
    const ats = o.at === "both" ? ["hand", "hand2"] : [o.at || "hand"];
    return ats.map((at) => {
      let P;
      let fore = 180;
      if (at === "hand" || at === "hand2") {
        const h = handTip(J, at, pose);
        P = h.tip;
        fore = h.fore;
      } else {
        P = point(J, at, pose);
      }
      if (o.offset) P = add(P, o.offset);
      const ang = pose.obj !== undefined ? pose.obj : fore + (o.rel === undefined ? 90 : o.rel);
      switch (o.type) {
        case "db": {
          const d = dir(ang);
          const p1 = add(P, d, -7);
          const p2 = add(P, d, 7);
          const n = dir(ang + 90);
          return line(p1, p2, "fo") + line(add(p1, n, -5), add(p1, n, 5), "fo fo-plate") + line(add(p2, n, -5), add(p2, n, 5), "fo fo-plate");
        }
        case "kb":
          return line(P, add(P, [0, 4]), "fo") + circle(add(P, [0, 10]), 6.5, "fo-fill");
        case "bar":
          return circle(P, 9, "fo-ring") + circle(P, 2.5, "fo-fill");
        case "ezbar":
          return circle(P, 7, "fo-ring") + circle(P, 2, "fo-fill");
        case "ring":
          return line(add(P, [0, -4]), [P[0], -10], "fc") + circle(P, 4.5, "fo-ring");
        case "wheel":
          return circle(add(P, [0, 4]), 6, "fo-ring");
        case "handle":
          return `<rect x="${f1(P[0] - 7)}" y="${f1(P[1] + 1)}" width="14" height="${f1(GROUND - P[1] - 1)}" rx="2" class="fo-fill"/>`;
        case "roller":
          return line(add(P, [-7, 0]), add(P, [7, 0]), "fo fo-plate");
        case "stick": {
          const e = add(P, dir(ang), 16);
          return line(P, e, "fo") + circle(e, 4, "fo-fill");
        }
        default:
          throw new Error("unknown object: " + o.type);
      }
    }).join("");
  }


  // ---------- anime girl style (replaces the stick figure when a design is chosen) ----------

  const DESIGNS = {
    ponytail: { name: "Ponytail", hair: "#3a2a2c", skin: "#f7d6c2", top: "#f3f1f8", shorts: "#3f4b7a", shoe: "#ffffff", acc: "#ef7ea3", cut: "ponytail" },
    twin:     { name: "Twin tails", hair: "#1f2a44", skin: "#f7d6c2", top: "#8fc3ea", shorts: "#2b3556", shoe: "#ffffff", acc: "#ffd166", cut: "twin" },
    bob:      { name: "Bob and headband", hair: "#7b4a2d", skin: "#f5d0b9", top: "#d9dde6", shorts: "#2c2f3a", shoe: "#bfe8de", acc: "#58c4a8", cut: "bob" },
    bun:      { name: "Top bun", hair: "#a2603a", skin: "#f8d9c6", top: "#ffffff", shorts: "#566a9c", shoe: "#ffffff", acc: "#5b6fb5", cut: "bun" },
    braid:    { name: "Long braid", hair: "#d6a85c", skin: "#f6d3bd", top: "#2f3550", shorts: "#8b93a8", shoe: "#ffffff", acc: "#7fb6e6", cut: "braid" }
  };
  let STYLE = "ponytail";
  const lerp2 = (p, q, k) => [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k];
  const shade = (hex, f) => {
    const n = parseInt(hex.slice(1), 16);
    return "#" + [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(v * f).toString(16).padStart(2, "0")).join("");
  };
  const ln = (p, q, w, c) => `<line x1="${f1(p[0])}" y1="${f1(p[1])}" x2="${f1(q[0])}" y2="${f1(q[1])}" stroke="${c}" stroke-width="${w}" stroke-linecap="round"/>`;
  const pl = (a, w, c) => `<polyline points="${pts(a)}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;

  function girlHead(J, d) {
    const front = J.view === "front";
    const ang = angOf(sub(J.head, J.sh));
    const C = add(J.head, dir(ang), 3.5);
    const h = d.hair, hs = shade(d.hair, 0.82), sk = d.skin;
    let back = "", extra = "", face = "", bangs = "";
    const eyeX = front ? [-3.4, 3.4] : [3.9];
    switch (d.cut) {
      case "ponytail":
        back = `<path d="M-6 -6C-14 -9-20 -4-21 5-18 2-14 0.5-9 1Z" fill="${hs}"/><circle cx="-7.6" cy="-5.6" r="2.3" fill="${d.acc}"/>`;
        break;
      case "twin":
        back = `<path d="M-6 -5C-13 -4-17 3-16 12-13 7-10 3-7 0Z" fill="${hs}"/><path d="M-4 3C-10 5-13 11-12 18-9 13-7 9-4 6Z" fill="${h}"/><circle cx="-6.4" cy="-4.6" r="2" fill="${d.acc}"/><circle cx="-4.2" cy="3.6" r="2" fill="${d.acc}"/>`;
        if (front) back = `<path d="M-8 -3C-15 0-17 8-15 17-12 11-10 6-8 3Z" fill="${h}"/><path d="M8 -3C15 0 17 8 15 17 12 11 10 6 8 3Z" fill="${h}"/><circle cx="-8.2" cy="-2.4" r="2" fill="${d.acc}"/><circle cx="8.2" cy="-2.4" r="2" fill="${d.acc}"/>`;
        break;
      case "bob":
        back = `<path d="M-10 0C-11.5 -12 11 -12 9.6 -2C9 4 6 9.6 -1 9.8C-7 9.8 -10 6 -10 0Z" fill="${hs}"/>`;
        break;
      case "bun":
        back = `<circle cx="${front ? 0 : -3}" cy="-11" r="4.8" fill="${hs}"/><rect x="${front ? -3 : -6}" y="-8.6" width="6" height="2" rx="1" fill="${d.acc}"/>`;
        break;
      case "braid":
        back = `<path d="M-7 -4C-16 -2-22 7-24 19-21 20-18 20-16 19-15 11-12 5-8 3Z" fill="${hs}"/><path d="M-22 12L-17 14M-21 16L-16 18" stroke="${h}" stroke-width="1.2"/><circle cx="-20.4" cy="19.6" r="2.3" fill="${d.acc}"/>`;
        break;
    }
    face = `<circle cx="${front ? 0 : 0.8}" cy="0.8" r="8" fill="${sk}"/>`;
    bangs = front
      ? `<path d="M-9.4 0C-10.4 -11 10.4 -11 9.4 0 7.6 -4.4 3.6 -6 0 -3.4-3.6 -6-7.6 -4.4-9.4 0Z" fill="${h}"/>`
      : `<path d="M-9.4 -1C-10 -11 3.5 -12.5 9 -5.2L7.3 -3.4C5.4 -6.2 2.4 -7.2 0.6 -4.6-1 -6.8-4.4 -6.3-6 -3.6-7 -5-8.4 -4-9.4 -1Z" fill="${h}"/>`;
    if (d.cut === "bob") bangs += `<path d="M-9.6 -3.4C-5 -9.6 5 -10.6 9.6 -4" fill="none" stroke="${d.acc}" stroke-width="2.4" stroke-linecap="round"/>`;
    const eye = (x) => `<ellipse cx="${x}" cy="0.8" rx="1.5" ry="2.4" fill="#2a2433"/><circle cx="${x + 0.5}" cy="-0.1" r="0.7" fill="#fff"/>`;
    const blush = (x) => `<ellipse cx="${x + (x < 0 ? -0.6 : 0.8)}" cy="4.4" rx="2" ry="1.1" fill="#f08aa0" opacity=".55"/>`;
    const feat = eyeX.map((x) => eye(x) + blush(x)).join("");
    return ln(J.sh, C, 3.8, sk) + `<g transform="translate(${f1(C[0])} ${f1(C[1])}) rotate(${f1(ang)}) scale(1.28)">${back}${face}${feat}${bangs}${extra}</g>`;
  }

  function drawGirlBody(J, fig, d) {
    const front = J.view === "front";
    const farSk = shade(d.skin, 0.9), farSh = shade(d.shorts, 0.84), farShoe = shade(d.shoe, 0.86), farTop = shade(d.top, 0.88);
    const leg = (P, toe, far) => {
      const [h, kn, an] = P;
      return pl(P, 6.4, far ? farSk : d.skin) + ln(h, lerp2(h, kn, 0.6), 9.4, far ? farSh : d.shorts) + ln(an, toe, 6, far ? farShoe : d.shoe);
    };
    const arm = (P, far) => pl(P, 4.8, far ? farSk : d.skin) + ln(P[0], lerp2(P[0], P[1], 0.22), 6.4, far ? farTop : d.top) + `<circle cx="${f1(P[2][0])}" cy="${f1(P[2][1])}" r="2.8" fill="${far ? farSk : d.skin}"/>`;
    let s = leg(J.leg2, J.toe2, true) + arm(J.arm2, true);
    if (front) {
      const wl = lerp2(J.hipL, J.shL, 0.3), wr = lerp2(J.hipR, J.shR, 0.3);
      s += `<polygon points="${pts([J.shL, J.shR, J.hipR, J.hipL])}" fill="${d.top}" stroke="${d.top}" stroke-width="3" stroke-linejoin="round"/>`;
      s += `<polygon points="${pts([wl, wr, J.hipR, J.hipL])}" fill="${d.shorts}" stroke="${d.shorts}" stroke-width="3" stroke-linejoin="round"/>`;
    } else {
      s += ln(J.hip, J.sh, 10.6, d.top) + ln(J.hip, lerp2(J.hip, J.sh, 0.3), 11, d.shorts);
    }
    s += girlHead(J, d);
    s += leg(J.leg, J.toe, false) + arm(J.arm, false);
    return s;
  }

  function drawFigure(fig, pose, style) {
    const st = style || STYLE;
    const J = solve(fig, pose);
    let s = "";
    if (!fig.noFloor) s += line([0, GROUND], [200, GROUND], "fp fp-floor");
    (fig.props || []).forEach((pr) => { s += drawProp(pr); });
    (fig.cables || []).forEach((c) => {
      s += line(point(J, c.from, pose), point(J, c.to, pose), "fc");
    });
    if (pose.rope !== undefined) {
      const h = J.arm[2];
      const end = [h[0], h[1] + pose.rope];
      s += line(h, end, "fc") + `<rect x="${f1(end[0] - 5)}" y="${f1(end[1])}" width="10" height="6" rx="1" class="fo-fill"/>`;
    }
    if (st !== "stick" && DESIGNS[st]) {
      s += drawGirlBody(J, fig, DESIGNS[st]);
    } else {
    const far = fig.view === "front" ? "fb" : "fb fb-far";
    s += `<polyline points="${pts([...J.leg2, J.toe2])}" class="${far}"/>`;
    s += `<polyline points="${pts(J.arm2)}" class="${far}"/>`;
    if (fig.view === "front") {
      s += `<polygon points="${pts([J.shL, J.shR, J.hipR, J.hipL])}" class="fb-torso"/>`;
    } else {
      s += line(J.hip, J.sh, "fb fb-torso-line");
    }
    s += circle(J.head, L.headR, "fb-head");
    s += `<polyline points="${pts([...J.leg, J.toe])}" class="fb"/>`;
    s += `<polyline points="${pts(J.arm)}" class="fb"/>`;
    if (pose.wrist !== undefined) s += line(J.arm[2], add(J.arm[2], dir(pose.wrist), L.handSeg), "fb fb-hand");
    }
    (fig.objects || []).forEach((o) => { s += drawObject(o, J, pose); });
    return `<g transform="translate(0 ${f1(GROUND * (1 - SQUASH))}) scale(1 ${SQUASH})">${s}</g>`;
  }

  // ---------- figure definitions ----------

  function fig(key, def) {
    if (FIGURES[key]) throw new Error("duplicate figure: " + key);
    if (def.b) def.b = Object.assign({}, def.a, def.b);
    FIGURES[key] = def;
  }

  const STAND = { hip: [100, 77], t: 0, foot: [100, 137] };
  const FSTAND = { hip: [100, 77], t: 0, foot: [92, 137] };
  const HANG_ARMS = ["s", 2, 41];

  /** Straight-body pose (push-up, plank, ring row) from ankle and shoulder height. */
  function bodyLine(ankle, shY, extra, towardLeft) {
    const dy = ankle[1] - shY;
    const dx = Math.sqrt(101 * 101 - dy * dy) * (towardLeft ? -1 : 1);
    const S = [ankle[0] + dx, shY];
    const hip = [ankle[0] + (dx * 63) / 101, ankle[1] - (dy * 63) / 101];
    return Object.assign({ hip, t: angOf(sub(S, hip)), foot: ankle }, extra);
  }

  // Push
  fig("db_bench", {
    props: [{ bench: [52, 132, 105] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [115, 100], t: 270, hand: [84, 96], foot: [127, 137], fa: 90, eb: 1 },
    b: { hand: [78, 58] },
  });
  fig("db_floor_press", {
    objects: [{ type: "db", at: "both" }],
    a: { hip: [125, 135], t: 270, hand: [107, 118], foot: [142, 137], fa: 90 },
    b: { hand: [88, 94] },
  });
  fig("push_up", {
    a: bodyLine([38, 132], 97, { hand: [133, 138], fa: 170 }),
    b: bodyLine([38, 132], 124, { hand: [133, 138], fa: 170 }),
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("handle_push_up", {
    objects: [{ type: "handle" }],
    a: bodyLine([38, 132], 90, { hand: [130, 131], fa: 170 }),
    b: bodyLine([38, 132], 127, { hand: [130, 131], fa: 170 }),
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("decline_push_up", {
    props: [{ bench: [16, 62, 105] }],
    a: bodyLine([40, 100], 97, { hand: [141, 138], fa: 170 }),
    b: bodyLine([40, 100], 124, { hand: [141, 138], fa: 170 }),
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("ring_push_up", {
    objects: [{ type: "ring" }],
    a: bodyLine([38, 132], 84, { hand: [127, 124], fa: 170 }),
    b: bodyLine([38, 132], 118, { hand: [127, 124], fa: 170 }),
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("incline_ring_push_up", {
    objects: [{ type: "ring" }],
    a: bodyLine([40, 132], 52, { hand: [110, 92], fa: 170 }),
    b: bodyLine([40, 132], 80, { hand: [110, 92], fa: 170 }),
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("chest_dip", {
    props: [{ line: [106, 87, 106, 140] }, { hbar: [90, 122, 85] }],
    a: { hip: [102, 76], t: 5, hand: [106, 82], foot: [80, 104] },
    b: { hip: [96, 98], t: 25, foot: [74, 124] },
    timing: [1.6, 0.2, 1.1, 0.3],
  });
  fig("incline_db_press", {
    props: [{ bench: [96, 140, 108] }, { incline: [116, 110, 74, 86] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [118, 103], t: 300, hand: [94, 82], foot: [146, 137], fa: 90 },
    b: { hand: [80, 46] },
  });
  // Side view on a flat bench (changed for the life dashboard: the original top-down view folded the arms at the top).
  fig("db_fly", {
    props: [{ bench: [52, 132, 105] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [115, 100], t: 270, hand: [60, 120], foot: [127, 137], fa: 90, eb: 1 },
    b: { hand: [80, 59] },
    timing: [1.4, 0.3, 1.8, 0.3],
  });
  fig("reverse_fly", {
    view: "front", props: [{ rect: [48, 66, 92, 18] }], objects: [{ type: "db", at: "both", rel: 0 }],
    a: { hip: [118, 75], t: 270, hand: [84, 92], foot: [182, 82], eb: -1 },
    b: { hand: [78, 122] },
  });
  fig("cable_fly", {
    view: "front", props: [{ anchor: [188, 8] }], cables: [{ from: "hand2", to: [188, 8] }],
    a: Object.assign({}, FSTAND, { hand: [86, 80], hand2: [160, 38] }),
    b: { hand2: [104, 72] },
  });
  fig("seated_db_press", {
    view: "front", props: [{ rect: [84, 48, 32, 58] }, { rect: [76, 104, 48, 6] }], objects: [{ type: "db", at: "both", rel: 0 }],
    a: { hip: [100, 102], t: 0, hand: [80, 60], foot: [84, 137] },
    b: { hand: [92, 24] },
  });
  fig("standing_db_press", {
    view: "front", objects: [{ type: "db", at: "both", rel: 0 }],
    a: Object.assign({}, FSTAND, { hand: [80, 36] }),
    b: { hand: [92, -2] },
  });
  fig("pike_push_up", {
    objects: [{ type: "handle" }],
    a: { hip: [100, 76], t: 130, hand: [138, 132], foot: [66, 134], fa: 170 },
    b: { hip: [104, 80], t: 152 },
    timing: [1.4, 0.2, 1, 0.3],
  });
  fig("half_kneeling_press", {
    objects: [{ type: "db", rel: 0 }],
    a: { hip: [100, 98], t: 0, hand: [105, 58], hand2: [97, 96], foot: [70, 136], fa: 270, foot2: [128, 137], fa2: 90 },
    b: { hand: [102, 18] },
  });
  fig("lateral_raise", {
    view: "front", objects: [{ type: "db", at: "both", rel: 0 }],
    a: Object.assign({}, FSTAND, { hand: [86, 80] }),
    b: { hand: [56, 44] },
    timing: [1.6, 0.3, 2.2, 0.3],
  });
  fig("cable_lateral_raise", {
    view: "front", props: [{ anchor: [120, 138] }], cables: [{ from: "hand", to: [120, 138] }],
    a: Object.assign({}, FSTAND, { hand: [98, 84], hand2: [116, 78] }),
    b: { hand: [56, 44] },
    timing: [1.6, 0.3, 2.2, 0.3],
  });
  fig("leaning_lateral_raise", {
    view: "front", props: [{ wall: 150 }], objects: [{ type: "db", rel: 0 }],
    a: { hip: [102, 77], t: -10, foot: [92, 137], foot2: [110, 137], hand: [92, 88], hand2: [148, 52] },
    b: { hand: [52, 52] },
    timing: [1.6, 0.3, 2.2, 0.3],
  });
  fig("band_lateral_raise", {
    view: "front", cables: [{ from: "hand", to: "foot" }, { from: "hand2", to: "foot2" }],
    a: Object.assign({}, FSTAND, { hand: [86, 80] }),
    b: { hand: [56, 44] },
    timing: [1.6, 0.3, 2.2, 0.3],
  });
  fig("overhead_triceps", {
    props: [{ bench: [70, 112, 105] }], objects: [{ type: "db", rel: 0 }],
    a: { hip: [92, 102], t: 0, hand: [84, 60], foot: [124, 137], fa: 90, eb: 1 },
    b: { hand: [96, 22] },
  });
  fig("cable_overhead_triceps", {
    props: [{ anchor: [40, 100] }], cables: [{ from: "hand", to: [40, 100] }],
    a: { hip: [100, 78], t: 25, hand: [112, 36], foot: [126, 137], foot2: [84, 137], eb: 1 },
    b: { hand: [152, 20] },
  });
  fig("skull_crusher", {
    props: [{ bench: [52, 132, 105] }], objects: [{ type: "db", at: "both", rel: 0 }],
    a: { hip: [115, 100], t: 270, hand: [66, 86], foot: [127, 137], fa: 90, eb: 1 },
    b: { hand: [79, 58] },
  });
  fig("rope_pushdown", {
    props: [{ anchor: [128, -6] }], cables: [{ from: "hand", to: [128, -6] }],
    a: { hip: [98, 77], t: 8, hand: [118, 50], foot: [100, 137], eb: 1 },
    b: { hand: [110, 86] },
  });

  // Core
  fig("ab_wheel", {
    objects: [{ type: "wheel" }],
    a: { hip: [78, 105], t: 40, hand: [112, 130], foot: [45, 136], fa: 270 },
    b: { hip: [92, 118], t: 78, hand: [166, 130] },
    timing: [1.8, 0.3, 1.4, 0.4],
  });
  fig("ring_fallout", {
    objects: [{ type: "ring" }],
    a: { hip: [80, 104], t: 30, hand: [114, 98], foot: [45, 136], fa: 270 },
    b: { hip: [94, 114], t: 62, hand: [166, 72] },
    timing: [1.8, 0.3, 1.4, 0.4],
  });
  fig("plank", { a: { hip: [102, 122], t: 80, hand: [160, 137], foot: [40, 132], fa: 170, eb: 1 } });
  fig("hanging_knee_raise", {
    props: [{ bar: [100, 0] }],
    a: { hip: [99, 80], t: 0, hand: [100, 1], foot: [86, 128] },
    b: { hip: [104, 80], t: -10, foot: [124, 106] },
    timing: [1.2, 0.4, 1.8, 0.4],
  });
  fig("lying_leg_raise", {
    a: { hip: [100, 135], t: 270, hand: [96, 137], foot: [158, 108] },
    b: { hip: [100, 128], t: 261, foot: [104, 66] },
    timing: [1.4, 0.4, 2, 0.3],
  });
  fig("bench_reverse_crunch", {
    props: [{ bench: [40, 132, 105] }],
    a: { hip: [115, 100], t: 270, hand: [56, 104], foot: [146, 70] },
    b: { hip: [110, 92], t: 256, foot: [104, 56] },
    timing: [1.2, 0.3, 2, 0.3],
  });
  fig("side_plank", {
    view: "front",
    a: { hip: [99, 114], t: 70, foot: [40, 136], foot2: [40, 136], hand: [104, 104], hand2: [158, 138], eb2: 1 },
  });
  fig("suitcase_hold", {
    view: "front", objects: [{ type: "kb" }],
    a: Object.assign({}, FSTAND, { hand: [80, 84], hand2: [118, 82] }),
  });
  fig("reverse_crunch", {
    a: { hip: [110, 135], t: 270, hand: [100, 137], foot: [142, 104] },
    b: { hip: [108, 128], t: 258, foot: [106, 90] },
    timing: [1.2, 0.3, 2.4, 0.3],
  });
  fig("seated_in_out", {
    a: { hip: [100, 135], t: 320, hand: [66, 137], foot: [160, 116] },
    b: { foot: [120, 112] },
  });
  fig("dead_bug", {
    a: { hip: [110, 135], t: 270, hand: [72, 94], hand2: [72, 94], foot: [140, 104], foot2: [140, 104] },
    b: { hand: [30, 128], foot: [172, 128] },
    timing: [1.8, 0.4, 1.4, 0.4],
  });
  fig("hollow_hold", { a: { hip: [100, 135], t: 282, hand: [24, 122], foot: [162, 124] } });
  fig("bird_dog", {
    a: { hip: [72, 104], t: 90, hand: [110, 138], hand2: [110, 138], foot: [42, 136], foot2: [42, 136], fa: 270, fa2: 270 },
    b: { hand: [150, 98], foot2: [8, 100], fa2: 250 },
    timing: [1.6, 0.6, 1.4, 0.4],
  });
  fig("russian_twist", {
    view: "front", objects: [{ type: "db", rel: 0 }],
    a: { hip: [100, 126], t: 0, hand: [74, 106], hand2: [78, 106], foot: [80, 134], foot2: [120, 134], kb: -1, kb2: 1 },
    b: { hand: [122, 106], hand2: [126, 106] },
    timing: [0.9, 0.2, 0.9, 0.2],
  });
  fig("woodchop", {
    view: "front", props: [{ anchor: [182, 4] }], cables: [{ from: "hand", to: [182, 4] }],
    a: { hip: [100, 77], t: 0, foot: [86, 137], hand: [148, 32], hand2: [152, 32] },
    b: { hand: [72, 110], hand2: [76, 110] },
  });
  fig("pallof_press", {
    props: [{ anchor: [30, 62] }], cables: [{ from: "hand", to: [30, 62] }],
    a: Object.assign({}, STAND, { hand: [112, 60] }),
    b: { hand: [141, 60] },
  });

  // Legs
  fig("back_squat", {
    objects: [{ type: "bar" }],
    a: { hip: [100, 77], t: 10, hand: ["s", -5, 4], foot: [104, 137] },
    b: { hip: [76, 110], t: 42 },
    timing: [3, 1, 1.2, 0.4],
  });
  fig("goblet_squat", {
    objects: [{ type: "kb" }],
    a: { hip: [100, 77], t: 5, hand: ["s", 12, 10], foot: [104, 137] },
    b: { hip: [80, 112], t: 25 },
    timing: [2, 0.5, 1.2, 0.4],
  });
  fig("heels_elevated_goblet_squat", {
    props: [{ rect: [92, 132, 16, 6] }], objects: [{ type: "kb" }],
    a: { hip: [100, 74], t: 5, hand: ["s", 12, 10], foot: [102, 131], fa: 105 },
    b: { hip: [82, 108], t: 18 },
    timing: [2, 0.5, 1.2, 0.4],
  });
  fig("step_up", {
    props: [{ step: [112, 156, 100] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [100, 76], t: 6, foot: [130, 97], foot2: [96, 137], fa: 90, fa2: 90 },
    b: { hip: [128, 38], t: 3, foot2: [122, 80] },
  });
  fig("bulgarian_split_squat", {
    props: [{ bench: [24, 74, 104] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [98, 78], t: 5, foot: [128, 137], fa: 90, foot2: [60, 100], fa2: 280 },
    b: { hip: [92, 104], t: 12 },
    timing: [2, 0.3, 1.2, 0.4],
  });
  fig("split_squat", {
    objects: [{ type: "db", at: "both" }],
    a: { hip: [98, 78], t: 4, foot: [126, 137], fa: 90, foot2: [62, 132], fa2: 140 },
    b: { hip: [94, 104], t: 6 },
    timing: [2, 0.3, 1.2, 0.4],
  });
  fig("reverse_lunge", {
    objects: [{ type: "db", at: "both" }],
    a: { hip: [100, 77], t: 0, foot: [104, 137], fa: 90, foot2: [100, 137], fa2: 90 },
    b: { hip: [94, 104], t: 6, foot: [122, 137], foot2: [62, 132], fa2: 140 },
  });
  fig("romanian_deadlift", {
    objects: [{ type: "ezbar" }],
    a: { hip: [100, 77], t: 0, hand: HANG_ARMS, foot: [102, 137] },
    b: { hip: [84, 80], t: 72, hand: ["s", 1, 41] },
    timing: [2, 0.3, 1.2, 0.4],
  });
  fig("db_rdl", {
    objects: [{ type: "db", at: "both" }],
    a: { hip: [100, 77], t: 0, hand: HANG_ARMS, foot: [102, 137] },
    b: { hip: [84, 80], t: 72, hand: ["s", 1, 41] },
    timing: [2, 0.3, 1.2, 0.4],
  });
  fig("single_leg_rdl", {
    objects: [{ type: "db" }],
    a: { hip: [100, 77], t: 0, hand: HANG_ARMS, foot: [102, 137], foot2: [96, 128] },
    b: { hip: [86, 80], t: 76, hand: ["s", 1, 41], foot2: [26, 72], fa2: 180 },
    timing: [2, 0.4, 1.4, 0.4],
  });
  fig("good_morning", {
    objects: [{ type: "bar" }],
    a: { hip: [100, 77], t: 5, hand: ["s", -5, 4], foot: [102, 137] },
    b: { hip: [86, 80], t: 70 },
    timing: [2, 0.3, 1.2, 0.4],
  });
  fig("hip_thrust", {
    props: [{ bench: [24, 72, 100] }], objects: [{ type: "bar", at: "hip", offset: [0, -9] }],
    a: { hip: [102, 125], t: 317, hand: ["h", 2, -9], foot: [136, 137], fa: 90 },
    b: { hip: [108, 98], t: 270 },
    timing: [1.2, 1, 1.6, 0.3],
  });
  fig("single_leg_bridge", {
    a: { hip: [100, 134], t: 270, hand: [96, 137], foot: [124, 137], fa: 90, foot2: [156, 120] },
    b: { hip: [100, 114], t: 243, foot2: [152, 92] },
    timing: [1.2, 0.8, 1.4, 0.3],
  });
  fig("glute_bridge", {
    objects: [{ type: "bar", at: "hip", offset: [0, -9] }],
    a: { hip: [100, 134], t: 270, hand: ["h", 2, -9], foot: [124, 137], fa: 90 },
    b: { hip: [100, 114], t: 243 },
    timing: [1.2, 0.8, 1.4, 0.3],
  });
  fig("single_leg_calf_raise", {
    props: [{ step: [100, 150, 118] }, { wall: 152 }],
    a: { hip: [95, 60], t: 0, foot: [92.2, 122.5], fa: 60, foot2: ["h", -17, 36], hand: [140, 30] },
    b: { hip: [96, 49], foot: [94.2, 111.1], fa: 140 },
    timing: [2, 1, 3, 0.3],
  });
  fig("eccentric_heel_drop", {
    props: [{ step: [100, 150, 118] }, { wall: 152 }],
    a: { hip: [95, 60], t: 0, foot: [92.2, 122.5], fa: 60, foot2: [92.2, 122.5], fa2: 60, hand: [140, 30] },
    b: { hip: [96, 49], foot: [94.2, 111.1], fa: 140, foot2: [79, 85], fa2: 100 },
    timing: [3.5, 0.3, 0.8, 0.5],
  });
  fig("calf_raise", {
    objects: [{ type: "db", at: "both" }],
    a: { hip: [100, 75], t: 0, foot: [100, 137], fa: 90 },
    b: { hip: [98, 67], foot: [94, 131], fa: 135 },
    timing: [1.4, 1, 2.2, 0.3],
  });
  fig("seated_calf_raise", {
    props: [{ bench: [56, 100, 107] }], objects: [{ type: "db" }],
    a: { hip: [88, 103], t: 0, foot: [124, 137], fa: 90, hand: [120, 100] },
    b: { foot: [121, 130], fa: 135, hand: [118, 94] },
    timing: [1.4, 1, 2.2, 0.3],
  });
  fig("tibialis_raise", {
    props: [{ wall: 70 }],
    a: { hip: [78, 80], t: 352, foot: [112, 136], fa: 90 },
    b: { fa: 40 },
    timing: [1, 0.5, 1.6, 0.3],
  });
  fig("heel_walk", {
    a: { hip: [100, 79], t: 0, foot: [112, 134], foot2: [88, 134], fa: 45, fa2: 45, hand: ["s", -6, 40], hand2: ["s", 6, 40] },
    b: { foot: [88, 134], foot2: [112, 134], hand: ["s", 6, 40], hand2: ["s", -6, 40] },
    timing: [0.6, 0, 0.6, 0],
  });

  // Pull
  // Front view, hands on a horizontal bar a little wider than the shoulders, legs hanging with the knees slightly bent.
  const BAR = { hbar: [52, 148, 12] };
  const CHIN_A = { hip: [100, 90], t: 0, hand: [78, 12], foot: [93, 150] };
  const CHIN_B = { hip: [100, 54], t: 0, hand: [80, 12], foot: [93, 114] };
  fig("chin_up", { view: "front", noFloor: true, props: [BAR], a: CHIN_A, b: CHIN_B, timing: [1.2, 0.4, 2, 0.5] });
  fig("chin_up_negative", { view: "front", noFloor: true, props: [BAR], a: CHIN_A, b: CHIN_B, timing: [0.7, 0.4, 5, 0.6] });
  fig("band_chin_up", {
    view: "front", noFloor: true, props: [BAR], cables: [{ from: "knee", to: [100, 12] }], a: CHIN_A, b: CHIN_B, timing: [1.2, 0.4, 2, 0.5],
  });
  fig("flexed_arm_hang", { view: "front", noFloor: true, props: [BAR], a: Object.assign({}, CHIN_A, CHIN_B) });
  fig("dead_hang", { view: "front", noFloor: true, props: [BAR], a: CHIN_A });
  fig("scapular_pull_up", {
    view: "front", noFloor: true, props: [BAR],
    a: CHIN_A,
    b: { hip: [100, 84], foot: [93, 144] },
    timing: [0.8, 0.6, 1, 0.4],
  });
  fig("ring_row", {
    objects: [{ type: "ring" }],
    a: bodyLine([160, 136], 96, { hand: [67, 54], fa: 0, eb: 1 }, true),
    b: bodyLine([160, 136], 66, { hand: [67, 54], fa: 0, eb: 1 }, true),
  });
  fig("chest_supported_row", {
    props: [{ incline: [86, 112, 132, 74] }, { line: [104, 98, 104, 140] }], objects: [{ type: "db", at: "both" }],
    a: { hip: [90, 100], t: 50, hand: [121, 118], foot: [64, 137], fa: 90 },
    b: { hand: [106, 90] },
  });
  fig("one_arm_row", {
    props: [{ bench: [40, 132, 108] }], objects: [{ type: "db" }],
    a: { hip: [78, 76], t: 88, hand: [117, 116], hand2: [118, 106], foot: [98, 137], foot2: [48, 106], fa: 90, fa2: 270 },
    b: { hand: [104, 84] },
  });
  fig("bent_over_row", {
    objects: [{ type: "ezbar" }],
    a: { hip: [86, 80], t: 62, hand: ["s", 1, 40], foot: [102, 137] },
    b: { hand: ["s", -14, 20] },
  });
  fig("kneeling_pulldown", {
    props: [{ anchor: [118, -8] }], cables: [{ from: "hand", to: [118, -8] }],
    a: { hip: [95, 104], t: -6, hand: [110, 24], foot: [64, 136], fa: 270 },
    b: { hand: [106, 64] },
  });
  fig("straight_arm_pulldown", {
    props: [{ anchor: [158, -8] }], cables: [{ from: "hand", to: [158, -8] }],
    a: { hip: [94, 79], t: 28, hand: [140, 16], foot: [104, 137] },
    b: { hand: [110, 87] },
  });
  fig("band_pulldown", {
    view: "front", props: [{ hbar: [56, 144, -6] }], cables: [{ from: "hand", to: [82, -6] }, { from: "hand2", to: [118, -6] }],
    a: Object.assign({}, FSTAND, { hand: [74, -2] }),
    b: { hand: [80, 38] },
  });
  fig("face_pull", {
    props: [{ anchor: [176, 32] }], cables: [{ from: "hand", to: [176, 32] }],
    a: { hip: [98, 77], t: -6, hand: [134, 36], foot: [100, 137], eb: -1 },
    b: { hand: [104, 30] },
  });
  fig("band_pull_apart", {
    view: "front", cables: [{ from: "hand", to: "hand2" }],
    a: Object.assign({}, FSTAND, { hand: [94, 48] }),
    b: { hand: [58, 46] },
  });
  fig("hammer_curl", {
    objects: [{ type: "db" }],
    a: Object.assign({}, STAND, { hand: HANG_ARMS }),
    b: { hand: ["s", 13, 4] },
  });
  fig("db_curl", {
    objects: [{ type: "db", rel: 0 }],
    a: Object.assign({}, STAND, { hand: HANG_ARMS }),
    b: { hand: ["s", 13, 4] },
  });
  fig("cross_body_curl", {
    view: "front", objects: [{ type: "db", rel: 0 }],
    a: Object.assign({}, FSTAND, { hand: [86, 80], hand2: [114, 80] }),
    b: { hand: [106, 46] },
  });
  fig("cable_curl", {
    props: [{ anchor: [128, 138] }], cables: [{ from: "hand", to: [128, 138] }],
    a: Object.assign({}, STAND, { hand: HANG_ARMS }),
    b: { hand: ["s", 13, 4] },
  });
  fig("ez_curl", {
    objects: [{ type: "ezbar" }],
    a: Object.assign({}, STAND, { hand: HANG_ARMS }),
    b: { hand: ["s", 14, 2] },
  });
  fig("drag_curl", {
    objects: [{ type: "ezbar" }],
    a: Object.assign({}, STAND, { hand: ["s", 3, 41] }),
    b: { hand: ["s", 4, 12] },
  });
  fig("incline_curl", {
    props: [{ bench: [96, 140, 108] }, { incline: [114, 110, 78, 78] }], objects: [{ type: "db" }],
    a: { hip: [116, 103], t: 315, hand: [89, 118], foot: [148, 137], fa: 90 },
    b: { hand: [103, 84] },
  });
  fig("wrist_roller", {
    objects: [{ type: "roller" }],
    a: Object.assign({}, STAND, { hand: [142, 40], rope: 72 }),
    b: { rope: 22 },
    timing: [4, 0.4, 4, 0.4],
  });
  fig("farmer_hold", {
    objects: [{ type: "kb", at: "both" }],
    a: Object.assign({}, STAND, { hand: HANG_ARMS }),
  });

  // Prehab
  fig("single_leg_balance", {
    view: "front",
    a: { hip: [98, 77], t: 0, foot: [96, 137], foot2: [112, 108], kb2: -1, hand: [72, 78], hand2: [126, 78] },
    b: { hip: [102, 77], t: 2 },
    timing: [2, 0, 2, 0],
  });
  fig("ankle_alphabet", {
    props: [{ bench: [52, 96, 107] }],
    a: { hip: [84, 103], t: 0, foot: [136, 108], fa: 60, foot2: [116, 137], fa2: 90 },
    b: { fa: 140 },
    timing: [1, 0.1, 1, 0.1],
  });
  fig("wrist_curl", {
    props: [{ bench: [56, 98, 107] }], objects: [{ type: "db" }],
    a: { hip: [86, 103], t: 28, foot: [122, 137], fa: 90, hand: [126, 98], wrist: 150 },
    b: { wrist: 30 },
    timing: [1.2, 0.3, 1.6, 0.3],
  });
  fig("pronation_supination", {
    props: [{ bench: [56, 98, 107] }], objects: [{ type: "stick" }],
    a: { hip: [86, 103], t: 28, foot: [122, 137], fa: 90, hand: [126, 98], wrist: 90, obj: 0 },
    b: { obj: 80 },
    timing: [1.6, 0.3, 1.6, 0.3],
  });

  // ---------- public API ----------

  /**
   * View box that frames the figure over its whole movement, zoomed in (4:3 like the full view,
   * never smaller than 100 wide). Cached per figure.
   */
  const VB = {};
  function viewBox(key) {
    if (VB[key]) return VB[key];
    const f = FIGURES[key];
    const FULL = [0, -10, 200, 160];
    if (!f) return (VB[key] = FULL);
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    const take = (p) => { const y = GROUND + (p[1] - GROUND) * SQUASH; x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, y); y1 = Math.max(y1, y); };
    const total = f.b ? (f.timing || [1.2, 0.3, 1.2, 0.4]).reduce((a, b) => a + b, 0) : 0;
    for (let i = 0; i <= (f.b ? 24 : 0); i++) {
      const J = solve(f, poseAt(f, (total * i) / 24));
      [J.head, J.hip, J.sh, J.toe, J.toe2, ...J.arm, ...J.arm2, ...J.leg, ...J.leg2].forEach(take);
      take([J.head[0], J.head[1] - L.headR - 3]);
    }
    const pad = 13;
    x0 -= pad; x1 += pad; y0 -= pad + 6; y1 += pad + 2;
    let w = Math.max(x1 - x0, 100), h = Math.max(y1 - y0, 80);
    if (w / h < 1.25) w = h * 1.25; else h = w / 1.25;
    if (w >= 200) return (VB[key] = FULL);
    let x = (x0 + x1) / 2 - w / 2, y = (y0 + y1) / 2 - h / 2;
    x = Math.min(Math.max(x, 0), 200 - w); y = Math.min(Math.max(y, -30), 175 - h);
    return (VB[key] = [x, y, w, h].map((n) => Math.round(n * 10) / 10));
  }

  /** Static SVG markup for a figure at a given time (0 = start pose). */
  function svg(key, t, cls) {
    const f = FIGURES[key];
    if (!f) return `<svg viewBox="0 -10 200 160" class="${cls || "fig"} fig-missing"><text x="100" y="75" text-anchor="middle">no drawing</text></svg>`;
    const pose = poseAt(f, t || 0);
    return `<svg viewBox="${viewBox(key).join(" ")}" class="${cls || "fig"}" data-fig="${key}" data-style="${STYLE}">${drawFigure(f, pose, STYLE)}</svg>`;
  }

  /** Pose to use for a still thumbnail: the end position shows the movement best. */
  function thumb(key, cls) {
    const f = FIGURES[key];
    if (!f || !f.b) return svg(key, 0, cls);
    const [ab] = f.timing || [1.2];
    return svg(key, ab, cls);
  }

  const active = new Set();
  let running = false;
  function frame(now) {
    active.forEach((el) => {
      if (!el.isConnected) { active.delete(el); return; }
      const f = FIGURES[el.dataset.fig];
      if (f && f.b) el.innerHTML = drawFigure(f, poseAt(f, (now - el._start) / 1000), el.dataset.style);
    });
    if (active.size) requestAnimationFrame(frame);
    else running = false;
  }
  /** Start looping the animation of an SVG produced by svg(). */
  function animate(el) {
    if (!el || !FIGURES[el.dataset.fig]) return;
    el._start = performance.now();
    active.add(el);
    if (!running) { running = true; requestAnimationFrame(frame); }
  }
  function stop(el) { active.delete(el); }

  window.Figures = { viewBox, svg, thumb, animate, stop, keys: () => Object.keys(FIGURES), setStyle: (k) => { STYLE = DESIGNS[k] ? k : "stick"; }, style: () => STYLE, styles: () => Object.keys(DESIGNS).map((k) => ({ key: k, name: DESIGNS[k].name })) };
})();
