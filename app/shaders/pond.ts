/**
 * 池の描画で使うシェーダー一式。
 *
 * 描画順は「湖底・魚・粒子 → 水面の屈折 → レンズ → 横/縦ブルーム → 最終合成」。
 * フルスクリーンパスのUVは常に左下(0, 0)〜右上(1, 1)で、距離を扱う箇所では
 * 対象の中心をUVから差し引き、`vec2(uAspect, 1.0)`を掛けて縦幅基準の座標へ直す。
 * また水中ターゲットのAは最終透過率ではなく、後段の水面パスが湖底と魚・白粒子を
 * 異なる深さで屈折させるための光学マスクとして受け渡している。
 */

/** UVをそのまま渡し、全画面パスと魚の平面メッシュで共有する頂点シェーダー。 */
export const passVertexShader = /* glsl */ `
  varying vec2 vUv;

  void main() {
    // 各フルスクリーンパスで共通利用するUVをそのまま渡す。
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/** 湖底の砂、砂粒、波間から落ちる光を生成する水中レイヤーの背景パス。 */
export const sandFragmentShader = /* glsl */ `
  varying vec2 vUv;

  uniform float uTime;
  uniform float uAspect;
  uniform vec2 uResolution;

  // 連続座標から再現可能な疑似乱数を作り、砂模様の格子点値として使う。
  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  // 格子点の乱数を3次補間し、セル境界で滑らかにつながる値ノイズにする。
  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0)), f.x),
      f.y
    );
  }

  float fbm(vec2 p) {
    // 大小の砂のうねりを4層のノイズで作る。
    float value = 0.0;
    float amplitude = 0.52;
    mat2 rotation = mat2(0.82, 0.57, -0.57, 0.82);
    for (int i = 0; i < 4; i++) {
      value += valueNoise(p) * amplitude;
      p = rotation * p * 2.03 + 7.1;
      amplitude *= 0.48;
    }
    return value;
  }

  void main() {
    // アスペクト補正により、縦横どちらの画面でも砂模様の尺度を揃える。
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    float slowTime = uTime * 0.055;

    // 低周波は地形の大きな色むら、高周波は砂の細部、正弦波は緩い砂丘を担う。
    float broadSand = fbm(p * 2.4);
    float fineSand = fbm(p * 11.0 + 9.7);
    float dune = sin(p.x * 5.1 + p.y * 2.7 + broadSand * 3.2) * 0.5 + 0.5;

    // 湖底を一段濃くし、金魚と白い粒子が沈まない黄土色へ寄せる。
    vec3 deepSand = vec3(0.180, 0.102, 0.036);
    vec3 warmSand = vec3(0.455, 0.292, 0.112);
    vec3 coolSand = vec3(0.165, 0.155, 0.092);
    vec3 color = mix(deepSand, warmSand, broadSand * 0.76 + dune * 0.16);
    color = mix(color, coolSand, smoothstep(0.57, 0.94, fineSand) * 0.24);

    // 水流ノイズで光の筋を局所的に歪め、規則的な網目に見えないようにする。
    vec2 waveWarp = vec2(
      valueNoise(p * 3.1 + vec2(slowTime * 0.42, 7.3)),
      valueNoise(p * 3.5 + vec2(13.7, -slowTime * 0.36))
    ) - 0.5;
    vec2 waveP = p + waveWarp * 0.095;
    float causticA = sin(waveP.x * 27.0 + sin(waveP.y * 18.0 + slowTime * 1.9) * 2.1);
    float causticB = sin(waveP.y * 24.0 - sin(waveP.x * 15.0 - slowTime * 1.4) * 2.4);
    float causticC = sin((waveP.x + waveP.y) * 19.0 + slowTime * 1.1);
    float caustics = 1.0 - abs((causticA + causticB + causticC * 0.45) / 2.45);
    caustics = pow(clamp(caustics, 0.0, 1.0), 8.2);
    float wavePatch = valueNoise(p * 1.45 + vec2(slowTime * 0.18, -slowTime * 0.11));
    wavePatch = smoothstep(0.22, 0.78, wavePatch);
    float waveVariation = mix(0.16, 1.0, wavePatch) * mix(0.68, 1.0, broadSand);
    // 光網を控えめにし、濃淡の塊がゆっくり通り過ぎる実際の波間へ寄せる。
    color += vec3(1.0, 0.955, 0.765) * caustics * waveVariation * 0.044;

    float sunSweep = sin((p.x * 0.8 - p.y) * 5.0 + slowTime * 0.7) * 0.5 + 0.5;
    sunSweep = smoothstep(0.72, 1.0, sunSweep) * (0.35 + broadSand * 0.65);
    color += vec3(1.0, 0.940, 0.765) * sunSweep * 0.023;

    // 画素固定の微細粒と、まばらな暗い砂粒を重ねてザラつきを出す。
    float grain = hash21(floor(gl_FragCoord.xy * 0.82) + floor(uResolution * 0.37)) - 0.5;
    float microGrain = hash21(floor(gl_FragCoord.yx * 0.47) + 31.7) - 0.5;
    float darkSpeck = smoothstep(0.91, 0.995, hash21(floor(gl_FragCoord.xy / 1.65) + 83.1));
    float paleSpeck = smoothstep(0.955, 0.999, hash21(floor(gl_FragCoord.yx / 2.2) + 19.4));
    color += grain * 0.036 + microGrain * 0.018;
    color -= vec3(0.145, 0.105, 0.052) * darkSpeck * 0.34;
    color += vec3(0.205, 0.160, 0.085) * paleSpeck * 0.22;

    // UVそのものを使うことで、模様とは独立した画面周辺の自然な減光にする。
    float edgeDistance = length((vUv - 0.5) * vec2(0.74, 1.0));
    float vignette = smoothstep(0.18, 0.72, edgeDistance);
    color *= 1.035 - vignette * 0.105;

    // RGBは湖底として描きつつ、Aは後段で金魚だけを識別する光学マスクへ空けておく。
    gl_FragColor = vec4(color, 0.0);
  }
`

/** 魚の平面メッシュ上に、尾・上下のヒレ・湖底影を距離ベースの滑らかなマスクで描くパス。 */
export const fishFragmentShader = /* glsl */ `
  varying vec2 vUv;

  uniform float uTime;
  uniform float uPhase;
  uniform float uKind;
  uniform float uHit;
  uniform float uSeed;
  uniform float uSwim;
  uniform float uHeading;
  uniform float uVanish;

  // 楕円の正規化距離を、softness幅のsmoothstepで境界を滑らかにしたマスクへ変換する。
  float ellipseMask(vec2 p, vec2 center, vec2 radius, float softness) {
    float d = length((p - center) / radius);
    return 1.0 - smoothstep(1.0 - softness, 1.0 + softness, d);
  }

  // uSeedを混ぜ、個体ごとに同じ形で再現される消滅ノイズを作る。
  float fishHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7)) + uSeed * 19.7) * 43758.5453);
  }

  float fishNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(fishHash(i), fishHash(i + vec2(1.0, 0.0)), f.x),
      mix(fishHash(i + vec2(0.0, 1.0)), fishHash(i + vec2(1.0)), f.x),
      f.y
    );
  }

  void main() {
    // PlaneGeometryの拡大率(3.0, 1.55)と同じ魚ローカル座標へUVを展開する。
    vec2 p = (vUv - 0.5) * vec2(3.0, 1.55);
    // CPU側で積算した泳動時間を使い、緩急が変わっても尾の位相を飛ばさない。
    float flutter = sin(uTime * (3.15 + uSeed * 0.35) + uPhase);
    float flutterFine = sin(uTime * 5.8 + uPhase * 1.7);
    float flutterAmount = mix(0.72, 1.18, smoothstep(0.45, 1.75, uSwim));

    // 左側の尾びれは付け根を固定し、先端ほど大きくしならせる。
    vec2 tailP = p;
    float tailZone = clamp((-tailP.x - 0.52) / 0.96, 0.0, 1.0);
    tailP.y -= flutter * 0.12 * flutterAmount * tailZone * tailZone;
    float tailWidth = mix(0.075, 0.48, pow(tailZone, 0.64));
    float tailBounds = smoothstep(-1.49, -1.35, tailP.x)
      * (1.0 - smoothstep(-0.68, -0.52, tailP.x));
    float tail = tailBounds
      * (1.0 - smoothstep(tailWidth - 0.035, tailWidth + 0.035, abs(tailP.y)));

    vec2 bodyP = vec2((p.x - 0.08) / 1.03, p.y / 0.425);
    float bodyDistance = length(bodyP);
    // 胴体自体は別メッシュで描くため、このマスクはヒレとの重なりを抑える用途に限る。
    float body = 1.0 - smoothstep(0.94, 1.025, bodyDistance);

    // 魚の回転を打ち消せる座標を作り、照明だけは画面左上に固定する。
    float headingCos = cos(uHeading);
    float headingSin = sin(uHeading);
    mat2 headingRotation = mat2(
      headingCos, headingSin,
      -headingSin, headingCos
    );

    float upperFin = ellipseMask(
      p,
      vec2(-0.08, 0.36 + flutterFine * 0.025),
      vec2(0.49, 0.13),
      0.13
    );
    float lowerFin = ellipseMask(
      p,
      vec2(-0.08, -0.36 - flutterFine * 0.025),
      vec2(0.49, 0.13),
      0.13
    );
    float fins = max(upperFin, lowerFin) * (1.0 - body * 0.35);

    // 魚の向きとは無関係に右下へ落ちる湖底の影を作り、水面パスで後から揺らす。
    mat2 inverseHeadingRotation = mat2(
      headingCos, -headingSin,
      headingSin, headingCos
    );
    vec2 floorShadowOffsetLocal = inverseHeadingRotation * vec2(0.20, -0.285);
    vec2 shadowP = vec2(
      (p.x - 0.08 - floorShadowOffsetLocal.x) / 1.14,
      (p.y - floorShadowOffsetLocal.y) / 0.47
    );
    float bodyShadow = 1.0 - smoothstep(0.76, 1.16, length(shadowP));
    vec2 shadowTailP = tailP - floorShadowOffsetLocal;
    float shadowTailZone = clamp((-shadowTailP.x - 0.52) / 0.96, 0.0, 1.0);
    float shadowTailWidth = mix(0.075, 0.48, pow(shadowTailZone, 0.64));
    float shadowTailBounds = smoothstep(-1.49, -1.35, shadowTailP.x)
      * (1.0 - smoothstep(-0.68, -0.52, shadowTailP.x));
    float tailShadow = shadowTailBounds
      * (1.0 - smoothstep(
        shadowTailWidth - 0.035,
        shadowTailWidth + 0.055,
        abs(shadowTailP.y)
      ));
    float shadow = max(bodyShadow, tailShadow * 0.72) * 0.18;

    vec3 redDeep = vec3(0.51, 0.035, 0.012);
    vec3 redGold = vec3(1.0, 0.585, 0.105);
    vec3 blackDeep = vec3(0.006, 0.005, 0.005);
    vec3 blackGold = vec3(0.40, 0.245, 0.095);
    vec2 screenLightDirection = normalize(vec2(-0.58, 0.82));

    float finRay = 0.5 + 0.5 * sin(tailP.y / max(tailWidth, 0.05) * 17.0 + tailZone * 4.0);
    vec3 redFin = mix(redDeep, redGold, 0.28 + finRay * 0.16);
    vec3 blackFin = mix(blackDeep, blackGold, 0.18 + finRay * 0.10);
    // uKind=0は赤、1は黒。中間値でも補間できる配色としてまとめておく。
    vec3 finColor = mix(redFin, blackFin, uKind);

    // 胴体は3Dメッシュへ任せ、ここでは透ける尾・ヒレと湖底影だけを描く。
    vec3 color = vec3(0.12, 0.085, 0.050);
    float alpha = shadow;
    color = mix(color, finColor, fins * 0.84);
    alpha = max(alpha, fins * 0.76);
    color = mix(color, finColor, tail * 0.93);
    alpha = max(alpha, tail * 0.90);

    float fishMask = max(tail, fins);
    // ヒレと尾にもごく細い反射を足し、3D胴体から光を途切れさせない。
    float silhouetteEdge = smoothstep(0.06, 0.42, fishMask)
      * (1.0 - smoothstep(0.64, 0.97, fishMask));
    vec2 silhouetteSeed = vec2(p.x * 0.43, p.y);
    vec2 silhouetteDirection = headingRotation
      * silhouetteSeed / max(length(silhouetteSeed), 0.0001);
    float silhouetteFacing = pow(
      max(dot(silhouetteDirection, screenLightDirection), 0.0),
      2.0
    );
    color += vec3(1.0, 0.93, 0.77) * silhouetteEdge * silhouetteFacing * 0.095;
    color = mix(color, vec3(1.0, 0.78, 0.39), uHit * fishMask * 0.38);

    // クリック後は細かな斑点から順に白くほどけ、粒子へ溶け込むように消える。
    float dissolveNoise = fishNoise(p * 7.4 + vec2(uSeed * 5.0, uTime * 0.035));
    dissolveNoise = mix(dissolveNoise, fishNoise(p * 15.0 - uSeed * 3.0), 0.28);
    float dissolveThreshold = uVanish * 1.24 - 0.16;
    float dissolveVisibility = smoothstep(
      dissolveThreshold,
      dissolveThreshold + 0.115,
      dissolveNoise
    );
    float dissolveEdge = (1.0 - smoothstep(
      0.018,
      0.095,
      abs(dissolveNoise - dissolveThreshold)
    )) * step(0.002, uVanish);
    color = mix(color, vec3(1.0, 0.985, 0.925), dissolveEdge * fishMask * 0.86);
    alpha = clamp(alpha * dissolveVisibility, 0.0, 1.0);

    if (alpha < 0.004) discard;
    gl_FragColor = vec4(color, alpha);
  }
`

/** 楕円体のオブジェクト座標と、非均一スケール補正済みのビュー法線を胴体へ渡す。 */
export const fishBodyVertexShader = /* glsl */ `
  varying vec3 vObjectPosition;
  varying vec3 vViewNormal;

  void main() {
    // 鱗と消滅模様は魚と一緒に動く必要があるため、変形前の局所座標を保持する。
    vObjectPosition = position;
    // normalMatrixに非均一スケールの逆転置が含まれ、楕円体の正しい曲面法線になる。
    vViewNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/** 3D楕円体の胴体に、体色・鱗・水中光沢・消滅境界を与えるフラグメントパス。 */
export const fishBodyFragmentShader = /* glsl */ `
  varying vec3 vObjectPosition;
  varying vec3 vViewNormal;

  uniform float uTime;
  uniform float uPhase;
  uniform float uKind;
  uniform float uHit;
  uniform float uSeed;
  uniform float uVanish;

  // 平面の尾・ヒレと同じhash式で個体差を共有し、同じ閾値推移で消滅タイミングを揃える。
  float bodyHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7)) + uSeed * 19.7) * 43758.5453);
  }

  float bodyNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(bodyHash(i), bodyHash(i + vec2(1.0, 0.0)), f.x),
      mix(bodyHash(i + vec2(0.0, 1.0)), bodyHash(i + vec2(1.0)), f.x),
      f.y
    );
  }

  void main() {
    // 法線・光源・視線はすべてビュー空間で揃え、魚の移動とは独立した照明にする。
    vec3 normalDirection = normalize(vViewNormal);
    vec3 viewDirection = vec3(0.0, 0.0, 1.0);
    vec3 lightDirection = normalize(vec3(-0.577, 0.816, 0.72));
    vec3 halfDirection = normalize(lightDirection + viewDirection);
    float facingView = max(dot(normalDirection, viewDirection), 0.0);
    // わずかな回り込みを持つ拡散光にし、水中の柔らかな陰影を保つ。
    float diffuse = clamp(
      (dot(normalDirection, lightDirection) + 0.22) / 1.22,
      0.0,
      1.0
    );

    // 実際の楕円体法線から明暗を作り、中央の膨らみと縁の落ち込みを表現する。
    float volumeLight = clamp(0.16 + diffuse * 0.88 + facingView * 0.08, 0.0, 1.0);
    vec3 redShadow = vec3(0.38, 0.015, 0.004);
    vec3 redLight = vec3(0.98, 0.205, 0.018);
    vec3 redGold = vec3(1.0, 0.50, 0.070);
    vec3 blackShadow = vec3(0.004, 0.003, 0.003);
    vec3 blackLight = vec3(0.115, 0.082, 0.052);
    vec3 blackGold = vec3(0.42, 0.255, 0.095);
    vec3 redBody = mix(redShadow, redLight, volumeLight);
    vec3 blackBody = mix(blackShadow, blackLight, volumeLight * 0.86);
    redBody += redGold * pow(diffuse, 3.0) * 0.13;
    blackBody += blackGold * pow(diffuse, 3.4) * 0.065;
    vec3 bodyColor = mix(redBody, blackBody, uKind);
    bodyColor *= 0.82 + facingView * 0.18;

    // 局所座標の交差波から鱗の凹凸を作り、光を向いた鱗だけを瞬かせる。
    float scalePattern = sin(
      (vObjectPosition.x + vObjectPosition.y * 0.48) * 27.0 + uSeed * 8.0
    ) * sin(
      vObjectPosition.y * 39.0
      - vObjectPosition.x * 4.0
      + vObjectPosition.z * 8.0
    );
    scalePattern = scalePattern * 0.5 + 0.5;
    bodyColor += (scalePattern - 0.5) * mix(0.030, 0.017, uKind);

    float halfLight = max(dot(normalDirection, halfDirection), 0.0);
    // 鱗ごとの粗さを少し変え、均一なプラスチック光沢に見えないようにする。
    float scaleRoughness = mix(72.0, 48.0, scalePattern);
    float wetSpecular = pow(halfLight, scaleRoughness);
    float softSheen = pow(halfLight, 13.0);
    float scaleSparkle = pow(scalePattern, 10.0)
      * pow(max(dot(normalDirection, halfDirection), 0.0), 26.0);
    scaleSparkle *= 0.80
      + sin(uTime * 1.85 + uPhase + uSeed * 17.0) * 0.20;
    bodyColor += vec3(1.0, 0.955, 0.82) * (
      wetSpecular * mix(0.34, 0.48, uKind)
      + softSheen * 0.045
      + scaleSparkle * mix(0.15, 0.23, uKind)
    );

    // 光と反対側の薄い縁へ透過光を足し、濡れた皮膚の厚みを感じさせる。
    vec2 lightDirection2d = normalize(lightDirection.xy);
    float transmission = pow(
      max(dot(-normalDirection.xy, lightDirection2d), 0.0),
      2.2
    ) * pow(1.0 - facingView, 1.35);
    bodyColor += mix(
      vec3(0.58, 0.055, 0.010),
      vec3(0.23, 0.125, 0.048),
      uKind
    ) * transmission * 0.22;
    bodyColor = mix(bodyColor, vec3(1.0, 0.78, 0.39), uHit * 0.32);

    // 2Dの尾・ヒレと同じノイズ閾値で、3D胴体も粒子へほどけるように消す。
    // 球面上で一方向の投影が引き伸びないよう、位置に応じてXY投影とXZ投影を混ぜる。
    vec2 dissolveCoordinates = mix(
      vObjectPosition.xy,
      vObjectPosition.xz,
      abs(vObjectPosition.y)
    );
    float dissolveNoise = bodyNoise(
      dissolveCoordinates * 9.0 + vec2(uSeed * 5.0, uTime * 0.035)
    );
    dissolveNoise = mix(
      dissolveNoise,
      bodyNoise(vObjectPosition.yz * 17.0 - uSeed * 3.0),
      0.28
    );
    float dissolveThreshold = uVanish * 1.24 - 0.16;
    float dissolveVisibility = smoothstep(
      dissolveThreshold,
      dissolveThreshold + 0.115,
      dissolveNoise
    );
    float dissolveEdge = (1.0 - smoothstep(
      0.018,
      0.095,
      abs(dissolveNoise - dissolveThreshold)
    )) * step(0.002, uVanish);
    bodyColor = mix(bodyColor, vec3(1.0, 0.985, 0.925), dissolveEdge * 0.88);

    // 通常時は胴体の光学マスクを欠かさず、消滅時だけ柔らかく透過させる。
    float alpha = dissolveVisibility;
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(bodyColor, alpha);
  }
`

/** CPU更新の位置・透明度・CSSピクセル粒径を、単一のPoints描画へ渡す頂点シェーダー。 */
export const particleVertexShader = /* glsl */ `
  attribute float aAlpha;
  attribute float aSize;

  uniform float uPixelRatio;

  varying float vAlpha;

  void main() {
    // CSSピクセル基準の粒径を端末のDPRへ合わせる。
    vAlpha = aAlpha;
    gl_PointSize = max(0.0, aSize * uPixelRatio * step(0.001, aAlpha));
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/** 各ポイントスプライトを、白い芯を持つ柔らかな円形粒子へ整形する。 */
export const particleFragmentShader = /* glsl */ `
  varying float vAlpha;

  void main() {
    // 中心だけ少し明るい柔らかな円にし、外縁をふんわり消す。
    // gl_PointCoordは各スプライト内の0〜1座標なので、0.5を引いて中心原点へ直す。
    vec2 p = gl_PointCoord - 0.5;
    float distanceToCenter = length(p) * 2.0;
    float softDisc = 1.0 - smoothstep(0.18, 1.0, distanceToCenter);
    float core = exp(-distanceToCenter * distanceToCenter * 7.5);
    float alpha = (softDisc * 0.66 + core * 0.28) * vAlpha;
    if (alpha < 0.003) discard;
    gl_FragColor = vec4(vec3(1.0, 0.985, 0.925), alpha);
  }
`

/** 明部抽出と1方向Gaussianぼかしを兼ね、横・縦の2パスでブルームを作る。 */
export const bloomFragmentShader = /* glsl */ `
  varying vec2 vUv;

  uniform sampler2D uScene;
  uniform vec2 uDirection;
  uniform float uPrefilter;

  vec3 prefilterBloom(vec3 color) {
    // 赤い胴体や砂そのものではなく、白金色へ寄った反射だけを抽出する。
    float luminance = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float whiteness = min(color.r, min(color.g, color.b));
    float brightness = max(luminance, whiteness * 1.20);
    float softKnee = smoothstep(0.34, 0.78, brightness);
    float reflectionBias = mix(
      0.42,
      1.0,
      smoothstep(0.10, 0.46, whiteness)
    );
    return color * softKnee * softKnee * reflectionBias;
  }

  vec3 readBloom(vec2 uv) {
    // uPrefilter=1の横パスだけ明部を抽出し、縦パスでは既に抽出済みの色をそのままぼかす。
    vec3 color = texture2D(
      uScene,
      clamp(uv, vec2(0.002), vec2(0.998))
    ).rgb;
    return mix(color, prefilterBloom(color), uPrefilter);
  }

  void main() {
    // 線形補間を利用した5サンプルのGaussianで、低解像度でも滑らかな光滲みにする。
    // uDirectionはCPU側で1テクセル幅に設定され、同じ式を横方向・縦方向へ再利用する。
    vec3 color = readBloom(vUv) * 0.227027;
    color += readBloom(vUv + uDirection * 1.384615) * 0.316216;
    color += readBloom(vUv - uDirection * 1.384615) * 0.316216;
    color += readBloom(vUv + uDirection * 3.230769) * 0.070270;
    color += readBloom(vUv - uDirection * 3.230769) * 0.070270;
    gl_FragColor = vec4(color, 1.0);
  }
`

/** レンズ合成済みの像へブルームを足し、表示用トーンマップと色空間変換を行う最終パス。 */
export const finalCompositeFragmentShader = /* glsl */ `
  varying vec2 vUv;

  uniform sampler2D uScene;
  uniform sampler2D uBloom;
  uniform float uBloomStrength;

  void main() {
    // レンズを含む完成像へ同じブルームを合成し、最後に一度だけ色変換する。
    vec3 linearColor = texture2D(uScene, vUv).rgb;
    linearColor += texture2D(uBloom, vUv).rgb * uBloomStrength;

    gl_FragColor = vec4(linearColor, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

/** 水中ターゲットへ流れと波紋の屈折・水面光・レンズの投影影を重ねる水面パス。 */
export const waterFragmentShader = /* glsl */ `
  #define RIPPLE_COUNT 10

  varying vec2 vUv;

  uniform sampler2D uScene;
  uniform float uTime;
  uniform float uAspect;
  uniform vec2 uResolution;
  uniform float uMotion;
  uniform vec2 uLensCenter;
  uniform vec2 uLensVelocity;
  uniform float uLensRadius;
  uniform float uLensScale;
  uniform float uLensPress;
  uniform float uLensWobble;
  // 各要素は (中心UV.x, 中心UV.y, 発生時刻, 強度)。強度0または有効時間外の要素は計算から除外する。
  uniform vec4 uRipples[RIPPLE_COUNT];

  void main() {
    // 流れと水面光の模様を画面比率に依存させない、中央原点のアスペクト補正座標。
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    // 二つの流れを交差させ、湖底と金魚の両方を常にごく薄く屈折させる。
    vec2 currentA = vec2(
      sin(p.y * 15.0 + uTime * 0.36),
      cos(p.x * 13.0 - uTime * 0.29)
    );
    vec2 currentB = vec2(
      cos((p.x + p.y) * 8.5 - uTime * 0.21),
      sin((p.x - p.y) * 10.5 + uTime * 0.25)
    );
    vec2 normalField = (currentA * 0.115 + currentB * 0.062) * uMotion;
    // 金魚のハイライトと同じ、正規化済みの左上光源を水面にも共有する。
    vec2 screenLightDirection = vec2(-0.577, 0.816);
    vec2 rippleSlope = vec2(0.0);
    float rippleHeight = 0.0;
    float rippleSupport = 0.0;
    float rippleHeightEnergy = 0.0;

    for (int i = 0; i < RIPPLE_COUNT; i++) {
      vec4 ripple = uRipples[i];
      float age = uTime - ripple.z;
      if (age >= 0.0 && age < 4.2 && ripple.w > 0.0) {
        vec2 delta = (vUv - ripple.xy) * vec2(uAspect, 1.0);
        float distanceToRipple = max(length(delta), 0.001);
        // 波面を有限速度で外へ進め、後方の複数リングだけを減衰させる。
        float frontRadius = age * 0.112;
        float behindFront = frontRadius - distanceToRipple;
        float arrived = smoothstep(-0.028, 0.012, behindFront);
        float trailingEnvelope = exp(-max(behindFront, 0.0) * 4.4);
        float ageEnvelope = exp(-age * 0.48);
        float envelope = arrived * trailingEnvelope * ageEnvelope;
        float phase = behindFront * 104.0;
        float amplitude = envelope * ripple.w;
        float waveHeight = sin(phase) * amplitude;
        float waveSlope = cos(phase) * amplitude;
        vec2 radialDirection = delta / distanceToRipple;
        // 高さと傾きを線形合成し、光も屈折も「重なった後」の一枚の波面から求める。
        rippleHeight += waveHeight;
        rippleSlope += radialDirection * waveSlope;
        rippleSupport += amplitude;
        rippleHeightEnergy += waveHeight * waveHeight;
      }
    }

    normalField += rippleSlope * 1.68;
    float waveCoherence = clamp(
      abs(rippleHeight) / max(rippleSupport, 0.001),
      0.0,
      1.0
    );
    // 同位相でだけ正になる交差エネルギーを、白飛びしない柔らかな増幅光にする。
    float constructiveInterference = max(
      rippleHeight * rippleHeight - rippleHeightEnergy,
      0.0
    );
    constructiveInterference *= smoothstep(0.20, 0.90, rippleSupport);
    constructiveInterference /= 1.0 + constructiveInterference * 0.82;

    // 合成後の傾きだけを照明するので、逆位相の波では明るい縁も自然に消える。
    float directionalRippleSlope = dot(rippleSlope, screenLightDirection);
    float ringLight = pow(max(directionalRippleSlope, 0.0), 1.28)
      * mix(0.30, 1.0, waveCoherence);
    float ringShadow = pow(max(-directionalRippleSlope, 0.0), 1.18)
      * mix(0.24, 0.88, waveCoherence);
    ringLight /= 1.0 + ringLight * 0.48;
    ringShadow /= 1.0 + ringShadow * 0.54;
    float ringShade = rippleHeight / (1.0 + abs(rippleHeight) * 0.44);

    // 波の曲率を小さな液体レンズとして扱い、RGBを僅かに異なる位置から読む。
    float normalLength = length(normalField);
    // ハードな上限ではなく漸近圧縮にし、重なった波の強弱を潰さず暴走だけを防ぐ。
    normalField *= inversesqrt(
      1.0 + normalLength * normalLength / (2.05 * 2.05)
    );
    // 湖底と魚を異なる深さとして屈折させ、背景に対して魚の輪郭を僅かに泳がせる。
    vec2 safeResolution = max(uResolution, vec2(1.0));
    vec2 floorOffset = normalField * vec2(3.15) / safeResolution;
    vec2 fishOffset = normalField * vec2(2.35) / safeResolution;
    vec2 floorUv = clamp(vUv + floorOffset, vec2(0.002), vec2(0.998));
    vec2 fishUv = clamp(vUv + fishOffset, vec2(0.002), vec2(0.998));
    vec4 floorSample = texture2D(uScene, floorUv);
    vec4 fishSample = texture2D(uScene, fishUv);
    // 単体0.18の湖底影が二枚重なっても除外し、魚本体と白粒子だけを拾う。
    // 背景がA=0、魚本体・白粒子側が高いAを書いた水中ターゲットを、擬似的な深度IDとして読む。
    float submergedMask = smoothstep(
      0.34,
      0.72,
      max(floorSample.a, fishSample.a)
    );
    float submergedEdge = 4.0 * submergedMask * (1.0 - submergedMask);
    vec2 selectedOffset = mix(floorOffset, fishOffset, submergedMask);
    vec2 redUv = clamp(vUv + selectedOffset * 1.14, vec2(0.002), vec2(0.998));
    vec2 blueUv = clamp(vUv + selectedOffset * 0.88, vec2(0.002), vec2(0.998));
    vec3 sceneColor;
    // 選んだ深度の周囲でRGBの屈折率を僅かに変え、水面由来の色分散も同時に作る。
    sceneColor.r = texture2D(uScene, redUv).r;
    sceneColor.g = mix(floorSample.g, fishSample.g, submergedMask);
    sceneColor.b = texture2D(uScene, blueUv).b;

    float movingLight = sin((p.x - p.y) * 18.0 + uTime * 0.23) * 0.5 + 0.5;
    movingLight *= sin((p.x + p.y * 0.7) * 11.0 - uTime * 0.17) * 0.5 + 0.5;
    // 水面の傾きから明暗を作るため、湖底だけでなく金魚の色にも同じ光が映り込む。
    float lightSlope = dot(normalField, screenLightDirection);
    float surfaceHighlight = smoothstep(0.16, 1.28, lightSlope);
    float surfaceShadow = smoothstep(0.14, 1.18, -lightSlope);
    vec3 surfaceNormal = normalize(vec3(-normalField * 0.46, 1.0));
    vec3 lightDirection3d = normalize(vec3(screenLightDirection, 1.16));
    float waterGlint = pow(max(dot(
      reflect(-lightDirection3d, surfaceNormal),
      vec3(0.0, 0.0, 1.0)
    ), 0.0), 32.0);
    waterGlint *= mix(0.30, 1.0, waveCoherence);

    // 屈折座標とは分離した微細法線で、輪郭を震わせず小さな反射だけを瞬かせる。
    vec2 microFacet = vec2(
      sin(dot(p, vec2(79.0, 53.0)) + uTime * 0.74),
      cos(dot(p, vec2(47.0, -83.0)) - uTime * 0.61)
    ) * 0.045 * uMotion;
    vec3 sparkleNormal = normalize(vec3(
      -(normalField + microFacet) * 0.46,
      1.0
    ));
    float sparkleAlignment = max(dot(
      reflect(-lightDirection3d, sparkleNormal),
      vec3(0.0, 0.0, 1.0)
    ), 0.0);
    float facetPhase = sin(
      dot(p, vec2(113.0, -97.0))
      + uTime * 1.05
      + rippleHeight * 2.4
    ) * 0.5 + 0.5;
    float twinkle = mix(0.58, 1.0, smoothstep(0.72, 0.98, facetPhase));
    float glintCore = pow(sparkleAlignment, 48.0)
      * twinkle
      * mix(0.32, 1.0, waveCoherence);
    float glintGlow = pow(sparkleAlignment, 9.0)
      * mix(0.30, 1.0, waveCoherence);
    float ringGlow = pow(clamp(ringLight, 0.0, 1.0), 0.58)
      * smoothstep(0.06, 0.34, rippleSupport);

    sceneColor = mix(sceneColor, vec3(0.77, 0.89, 0.82), 0.023);
    sceneColor += vec3(0.95, 1.0, 0.91) * movingLight * 0.022;
    sceneColor *= 1.0 - (1.0 - movingLight) * 0.014;
    sceneColor += vec3(1.0, 0.96, 0.80) * surfaceHighlight * 0.034;
    sceneColor *= 1.0 - surfaceShadow * 0.040;
    sceneColor += vec3(1.0, 0.97, 0.83) * waterGlint * 0.085;
    sceneColor += vec3(1.0, 0.975, 0.86) * glintCore * 0.155;
    sceneColor += vec3(1.0, 0.95, 0.79) * glintGlow * 0.014;
    sceneColor += vec3(0.98, 0.95, 0.78) * ringLight * 0.096;
    sceneColor += vec3(1.0, 0.95, 0.77) * ringGlow * 0.016;
    sceneColor *= 1.0 - ringShadow * 0.052;
    sceneColor += vec3(0.88, 0.86, 0.69) * max(ringShade, 0.0) * 0.040;
    sceneColor -= vec3(0.31, 0.23, 0.14) * max(-ringShade, 0.0) * 0.034;
    sceneColor += vec3(1.0, 0.955, 0.76) * constructiveInterference * 0.066;

    // 魚だけへ水面の明暗・波間光・青緑の吸収色を少し強く重ね、水中の層を作る。
    float fishLight = submergedMask * clamp(
      surfaceHighlight * 0.65
      + ringLight * 0.45
      + pow(movingLight, 2.2) * 0.28,
      0.0,
      1.0
    );
    float fishShade = submergedMask * clamp(
      surfaceShadow * 0.65 + ringShadow * 0.45,
      0.0,
      1.0
    );
    sceneColor = mix(
      sceneColor,
      sceneColor * vec3(0.92, 0.985, 0.96),
      submergedMask * 0.22
    );
    sceneColor += vec3(1.0, 0.93, 0.75) * fishLight * 0.052;
    sceneColor *= 1.0 - fishShade * 0.062;
    sceneColor += vec3(0.94, 0.98, 0.88)
      * submergedEdge * max(lightSlope, 0.0) * 0.030;
    sceneColor -= vec3(0.18, 0.13, 0.08)
      * submergedEdge * max(-lightSlope, 0.0) * 0.026;

    // レンズが湖底へ落とす影と集光リングを、強めに屈折したUVで波と一緒に揺らす。
    float lensFloorRadius = max(0.001, uLensRadius * uLensScale);
    vec2 awayFromLight = -screenLightDirection;
    vec2 projectedLensCenter = uLensCenter
      + vec2(awayFromLight.x / max(uAspect, 0.001), awayFromLight.y)
        * lensFloorRadius * 0.26;
    vec2 projectedUv = clamp(
      vUv + floorOffset * 1.48,
      vec2(0.002),
      vec2(0.998)
    );
    vec2 lensFloorP = (projectedUv - projectedLensCenter) * vec2(uAspect, 1.0);

    // 見えているレンズと同じ速度軸・押下量で影を潰し、もちもちした輪郭を一致させる。
    vec2 lensFloorVelocity = uLensVelocity * vec2(uAspect, 1.0);
    float lensVelocityLength = length(lensFloorVelocity);
    vec2 lensAxis = lensVelocityLength > 0.0001
      ? normalize(lensFloorVelocity)
      : vec2(1.0, 0.0);
    vec2 lensCrossAxis = vec2(-lensAxis.y, lensAxis.x);
    float lensStretch = min(lensVelocityLength * 0.62, 0.18)
      + uLensPress * 0.095;
    float lensAlong = dot(lensFloorP, lensAxis);
    float lensAcross = dot(lensFloorP, lensCrossAxis);
    vec2 shapedLensFloor = lensAxis * (lensAlong / (1.0 + lensStretch))
      + lensCrossAxis * (lensAcross / (1.0 - lensStretch * 0.48));
    float lensFloorAngle = atan(shapedLensFloor.y, shapedLensFloor.x);
    float lensFloorEdge = 1.0
      + sin(lensFloorAngle * 3.0 + uTime * 0.72) * 0.008
      + uLensWobble * (
        sin(lensFloorAngle * 3.0 + uTime * 1.85) * 0.032
        + sin(lensFloorAngle * 5.0 - uTime * 1.28) * 0.016
      );
    float lensFloorLength = length(shapedLensFloor);
    float lensFloorDistance = lensFloorLength
      / max(0.001, lensFloorRadius * lensFloorEdge);
    // 集光する側はレンズの変形軸ではなく画面座標で求め、光源方向を固定する。
    vec2 lensFloorDirection = lensFloorP / max(length(lensFloorP), 0.0001);
    float lensFloorShadow = 1.0 - smoothstep(0.58, 1.20, lensFloorDistance);
    float lensCaustic = exp(-pow((lensFloorDistance - 1.02) * 10.0, 2.0));
    float lensLightFacing = 0.28 + 0.72 * max(
      dot(lensFloorDirection, screenLightDirection),
      0.0
    );
    sceneColor *= 1.0 - lensFloorShadow * 0.088;
    sceneColor += vec3(1.0, 0.965, 0.82)
      * lensCaustic * (0.032 + lensLightFacing * 0.062);

    gl_FragColor = vec4(sceneColor, 1.0);
  }
`

/** 水面処理後の完成像を、移動・押下で変形する透明レンズ越しに再サンプリングするパス。 */
export const lensFragmentShader = /* glsl */ `
  varying vec2 vUv;

  uniform sampler2D uScene;
  uniform float uTime;
  uniform float uAspect;
  uniform vec2 uLensCenter;
  uniform vec2 uLensVelocity;
  uniform float uLensRadius;
  uniform float uLensScale;
  uniform float uPress;
  uniform float uWobble;
  uniform float uClickAge;
  uniform float uFocus;

  // アスペクト補正座標で求めた変位を、テクスチャ参照用のUV変位へ戻す。
  vec2 toUvSpace(vec2 aspectVector) {
    return vec2(aspectVector.x / uAspect, aspectVector.y);
  }

  void main() {
    vec3 baseColor = texture2D(uScene, vUv).rgb;
    vec2 p = (vUv - uLensCenter) * vec2(uAspect, 1.0);
    float coarseRadius = max(0.001, uLensRadius * uLensScale);
    // レンズから十分離れた画素は早期終了して、多重サンプリングを避ける。
    if (length(p) > coarseRadius * 1.55) {
      gl_FragColor = vec4(baseColor, 1.0);
      return;
    }

    vec2 velocity = uLensVelocity * vec2(uAspect, 1.0);
    float velocityLength = length(velocity);
    vec2 axis = velocityLength > 0.0001 ? normalize(velocity) : vec2(1.0, 0.0);
    vec2 crossAxis = vec2(-axis.y, axis.x);

    float stretch = min(velocityLength * 0.62, 0.18) + uPress * 0.095;
    float along = dot(p, axis);
    float across = dot(p, crossAxis);
    vec2 shaped = axis * (along / (1.0 + stretch))
      + crossAxis * (across / (1.0 - stretch * 0.48));

    float angle = atan(shaped.y, shaped.x);
    // 移動方向と押下量で楕円へ潰し、外周には低周波の生きた揺れを加える。
    float livingEdge = 1.0
      + sin(angle * 3.0 + uTime * 0.72) * 0.012
      + uWobble * (
        sin(angle * 3.0 + uTime * 1.85) * 0.052
        + sin(angle * 5.0 - uTime * 1.28) * 0.026
      );
    float radius = max(0.001, uLensRadius * uLensScale * livingEdge);
    float distanceField = length(shaped) / radius;
    float antialias = max(fwidth(distanceField) * 1.5, 0.003);
    float lensMask = 1.0 - smoothstep(1.0 - antialias, 1.0 + antialias, distanceField);

    vec2 shadowOffset = vec2(0.14, -0.19) * coarseRadius;
    vec2 shadowP = p - shadowOffset;
    float shadowField = length(shadowP) / max(0.001, uLensRadius * uLensScale);
    float outerShadow = (1.0 - smoothstep(0.98, 1.22, shadowField)) * (1.0 - lensMask);
    // 主な影は水面パスで屈折させるため、ここでは接地感だけを薄く残す。
    baseColor *= 1.0 - outerShadow * 0.085;
    baseColor += vec3(0.18, 0.125, 0.075) * outerShadow * 0.008;

    float radial = clamp(distanceField, 0.0, 1.0);
    float radialSquared = radial * radial;
    // 円の断面を球冠とみなし、中心ほど高く、外周で0になる高さを得る。
    float cap = sqrt(max(0.0, 1.0 - radialSquared));
    // 出力点より中心寄りの画素を読むことで、レンズ内の像を拡大して見せる。
    float magnification = mix(0.70, 0.965, radialSquared);

    // モチモチ変形後の球冠から法線を求め、反射と屈折を同じ曲面へ結びつける。
    vec2 capCoordinates = shaped / radius;
    vec2 capGradient = axis * (
      dot(capCoordinates, axis) / (1.0 + stretch)
    ) + crossAxis * (
      dot(capCoordinates, crossAxis) / (1.0 - stretch * 0.48)
    );
    vec3 surfaceNormal = normalize(vec3(
      capGradient * (0.52 / max(cap, 0.08)),
      1.0
    ));
    vec3 viewDirection = vec3(0.0, 0.0, 1.0);
    vec3 lightDirection = normalize(vec3(-0.577, 0.816, 0.72));
    vec3 halfDirection = normalize(lightDirection + viewDirection);
    float normalFacing = max(dot(surfaceNormal, viewDirection), 0.0);
    float halfFacing = max(dot(surfaceNormal, halfDirection), 0.0);
    vec3 transmittedDirection = refract(
      vec3(0.0, 0.0, -1.0),
      surfaceNormal,
      1.0 / 1.33
    );

    float clickEnvelope = exp(-max(uClickAge, 0.0) * 4.2) * step(0.0, uClickAge);
    float innerPulse = sin(radial * 22.0 - uClickAge * 12.0)
      * clickEnvelope * (1.0 - radial) * uWobble;
    vec2 radialDirection = length(p) > 0.0001 ? normalize(p) : vec2(0.0);
    vec2 refractedP = p * magnification
      + transmittedDirection.xy
        / max(-transmittedDirection.z, 0.22)
        * coarseRadius * (0.035 + cap * 0.065)
      + radialDirection * innerPulse * uLensRadius * 0.032;
    vec2 refractedUv = uLensCenter + toUvSpace(refractedP);

    float chromaAmount = mix(0.0008, 0.0038, pow(smoothstep(0.48, 1.0, radial), 2.2));
    vec2 spectralOffset = toUvSpace(radialDirection) * chromaAmount;
    refractedUv = clamp(refractedUv, vec2(0.002), vec2(0.998));

    // 赤・緑・青を僅かにずらして読み、外縁だけに自然な色収差を作る。
    vec3 glassColor;
    glassColor.r = texture2D(uScene, clamp(refractedUv + spectralOffset, vec2(0.002), vec2(0.998))).r;
    glassColor.g = texture2D(uScene, refractedUv).g;
    glassColor.b = texture2D(uScene, clamp(refractedUv - spectralOffset, vec2(0.002), vec2(0.998))).b;
    float luminance = dot(glassColor, vec3(0.2126, 0.7152, 0.0722));
    glassColor = mix(vec3(luminance), glassColor, 1.075);
    glassColor *= 1.025 + cap * 0.018;
    glassColor = mix(glassColor, vec3(0.93, 0.975, 0.97), cap * 0.025);

    // Schlick近似のFresnelとBlinn-Phong型のハイライトを球冠法線から求める。
    float fresnel = 0.028
      + 0.972 * pow(1.0 - normalFacing, 5.0);
    float surfaceSpecular = pow(halfFacing, 86.0) * 0.92
      + pow(halfFacing, 18.0) * 0.070;
    glassColor += vec3(1.0, 0.985, 0.925) * surfaceSpecular;
    glassColor += vec3(0.12, 0.15, 0.14) * fresnel * 0.12;

    vec3 color = mix(baseColor, glassColor, lensMask);
    // 距離場の等値線から細い縁を取り、光側と反対側で赤青を分けて厚みを示す。
    float rim = exp(-abs(distanceField - 1.0) * 54.0);
    float directionalRim = dot(radialDirection, normalize(vec2(-0.72, 0.69)));
    vec3 clearRim = vec3(0.90, 0.96, 0.92) * rim * (0.16 + uFocus * 0.12);
    vec3 spectralRim = vec3(
      max(directionalRim, 0.0),
      0.15,
      max(-directionalRim, 0.0)
    ) * rim * 0.15;
    color += clearRim + spectralRim;

    gl_FragColor = vec4(color, 1.0);
  }
`
