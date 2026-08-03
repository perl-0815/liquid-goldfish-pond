<script setup lang="ts">
import * as THREE from 'three'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  bloomFragmentShader,
  finalCompositeFragmentShader,
  fishBodyFragmentShader,
  fishBodyVertexShader,
  fishFragmentShader,
  lensFragmentShader,
  particleFragmentShader,
  particleVertexShader,
  passVertexShader,
  sandFragmentShader,
  waterFragmentShader
} from '../shaders/pond'

// 金魚一匹ぶんの描画情報と、群泳に使う擬似生命パラメータ。
// active な個体は通常遊泳から leaving（退場）または vanishing（獲得演出）へ分岐し、
// どちらも完了後は同じスロットを次回の入場に再利用する。
interface FishState {
  // root が個体全体の座標系を持ち、平面の尾・ヒレと立体の胴体をまとめて動かす。
  root: THREE.Group
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  material: THREE.ShaderMaterial
  bodyMesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>
  bodyMaterial: THREE.ShaderMaterial
  // position と heading は underwaterScene のワールド座標を基準にする。
  position: THREE.Vector2
  heading: number
  size: number
  speed: number
  phase: number
  seed: number
  kind: 0 | 1
  value: 1 | 5
  hitEnergy: number
  dart: number
  nextRipple: number
  pace: number
  targetPace: number
  nextPaceChange: number
  turnOffset: number
  targetTurnOffset: number
  nextTurnChange: number
  active: boolean
  age: number
  lifetime: number
  leaving: boolean
  exitHeading: number
  swimTime: number
  vanishing: boolean
  vanishProgress: number
}

// クリック時の白い光粒を固定長プールで再利用し、長時間のメモリ増加を防ぐ。
interface ParticleState {
  // CPU側ではワールド座標で物理を進め、毎フレーム BufferAttribute へ転送する。
  position: THREE.Vector2
  velocity: THREE.Vector2
  life: number
  maxLife: number
  seed: number
  size: number
  active: boolean
}

// 得点・時刻などDOMへ反映する値だけをVueで更新し、高頻度な描画状態は onMounted 内で直接更新する。
const canvasRef = ref<HTMLCanvasElement | null>(null)
const pondRef = ref<HTMLElement | null>(null)
const score = ref(0)
const timeText = ref('--:--')
const scorePulse = ref(false)
const displayScore = computed(() => score.value.toLocaleString('ja-JP'))

let teardownExperience: (() => void) | undefined
let clockTimer: ReturnType<typeof setInterval> | undefined
let scorePulseTimer: ReturnType<typeof setTimeout> | undefined

function updateClock() {
  const now = new Date()
  timeText.value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

// 得点の数字だけを短く弾ませ、テキストを増やさず成功を伝える。
function pulseScore() {
  scorePulse.value = false
  void nextTick(() => {
    scorePulse.value = true
    if (scorePulseTimer) clearTimeout(scorePulseTimer)
    scorePulseTimer = setTimeout(() => {
      scorePulse.value = false
    }, 560)
  })
}

onMounted(async () => {
  // Canvas の実寸が確定してから Three.js の描画系を組み立てる。
  // このスコープで生成する描画資源と入力購読は teardownExperience がまとめて所有・破棄する。
  await nextTick()
  const canvas = canvasRef.value
  const pond = pondRef.value
  if (!canvas || !pond) return

  updateClock()
  clockTimer = setInterval(updateClock, 1000)

  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  const coarsePointerQuery = window.matchMedia('(pointer: coarse)')
  // reduced-motionでも静止画にはせず、泳ぎ・背景流・粒子など継続アニメーションの速度と一部の揺れ幅を抑える。
  let motionAmount = reducedMotionQuery.matches ? 0.38 : 1
  let isDocumentHidden = document.hidden
  let isContextLost = false
  let width = 1
  let height = 1
  let aspect = 1
  let pixelRatio = 1
  let animationFrame = 0
  let lastFrame = performance.now()
  let startTime = lastFrame
  let rippleCursor = 0
  let particleCursor = 0
  let nextFishSpawn = 3.2
  let randomSeed = 928371
  let particleSeed = 481927
  // pointerdownからpointerup/cancelまでを一つの操作として追跡し、ドラッグをタップ扱いしない。
  let activePointerId: number | null = null
  let pointerDownPosition = new THREE.Vector2()
  let pointerTravel = 0
  let pendingFish: FishState | null = null
  let pressActive = false
  let pressMix = 0
  let lensScale = 1
  let lensScaleVelocity = 0
  let wobbleEnergy = 0.16
  let clickTime = -100
  let keyboardFocus = 0
  let keyboardReleaseTimer: ReturnType<typeof setTimeout> | undefined

  // リロードごとに同じ密度感を保ちつつ、自然なばらつきを作る乱数。
  const seededRandom = () => {
    randomSeed = (randomSeed * 16807) % 2147483647
    return (randomSeed - 1) / 2147483646
  }
  const particleRandom = () => {
    particleSeed = (particleSeed * 48271) % 2147483647
    return (particleSeed - 1) / 2147483646
  }

  // 多段シェーダーを安定して動かすため、DPR は resize 内で画素予算に合わせる。
  let renderer: THREE.WebGLRenderer
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance'
    })
  } catch {
    return
  }
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.02
  renderer.setClearColor(0x856138, 1)

  // 描画パイプライン:
  // underwaterScene → 水面の屈折 → レンズ合成 → 明部の縦横ブルーム → 画面への最終合成。
  // 各段を別Sceneにすることで、前段のRenderTargetを次段の全画面シェーダーへ渡す。
  const underwaterScene = new THREE.Scene()
  const waterScene = new THREE.Scene()
  const bloomHorizontalScene = new THREE.Scene()
  const bloomVerticalScene = new THREE.Scene()
  const lensScene = new THREE.Scene()
  const finalCompositeScene = new THREE.Scene()
  const underwaterCamera = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0.1, 10)
  underwaterCamera.position.z = 2
  const passCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  passCamera.position.z = 2

  const backgroundUniforms = {
    uTime: { value: 0 },
    uAspect: { value: 1 },
    uResolution: { value: new THREE.Vector2(1, 1) }
  }
  const backgroundMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: sandFragmentShader,
    uniforms: backgroundUniforms,
    depthTest: false,
    depthWrite: false
  })
  const backgroundGeometry = new THREE.PlaneGeometry(1, 1)
  const backgroundMesh = new THREE.Mesh(backgroundGeometry, backgroundMaterial)
  backgroundMesh.renderOrder = 0
  underwaterScene.add(backgroundMesh)

  const renderTargetOptions: THREE.RenderTargetOptions = {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false
  }
  const underwaterTarget = new THREE.WebGLRenderTarget(1, 1, renderTargetOptions)
  const waterTarget = new THREE.WebGLRenderTarget(1, 1, renderTargetOptions)
  const glassCompositeTarget = new THREE.WebGLRenderTarget(1, 1, renderTargetOptions)
  const bloomTargetA = new THREE.WebGLRenderTarget(1, 1, renderTargetOptions)
  const bloomTargetB = new THREE.WebGLRenderTarget(1, 1, renderTargetOptions)
  // 中間テクスチャでは色変換を挟まず、最終パスだけでトーンマッピングとsRGB出力を行う。
  underwaterTarget.texture.colorSpace = THREE.NoColorSpace
  waterTarget.texture.colorSpace = THREE.NoColorSpace
  glassCompositeTarget.texture.colorSpace = THREE.NoColorSpace
  bloomTargetA.texture.colorSpace = THREE.NoColorSpace
  bloomTargetB.texture.colorSpace = THREE.NoColorSpace

  // 各Vector4は「正規化中心x, y, 発生時刻, 強度」。固定長uniform配列を循環利用する。
  const rippleValues = Array.from(
    { length: 10 },
    () => new THREE.Vector4(0.5, 0.5, -100, 0)
  )
  const waterUniforms = {
    uScene: { value: underwaterTarget.texture },
    uTime: { value: 0 },
    uAspect: { value: 1 },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uMotion: { value: motionAmount },
    // 湖底へ投影するレンズの屈折影は、水面パス内で波と一緒に歪ませる。
    uLensCenter: { value: new THREE.Vector2(0.5, 0.5) },
    uLensVelocity: { value: new THREE.Vector2() },
    uLensRadius: { value: 0.14 },
    uLensScale: { value: 1 },
    uLensPress: { value: 0 },
    uLensWobble: { value: wobbleEnergy },
    uRipples: { value: rippleValues }
  }
  const waterMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: waterFragmentShader,
    uniforms: waterUniforms,
    depthTest: false,
    depthWrite: false
  })
  const passGeometry = new THREE.PlaneGeometry(2, 2)
  const waterMesh = new THREE.Mesh(passGeometry, waterMaterial)
  waterScene.add(waterMesh)

  // 明部抽出と縦横ぼかしを低解像度で行い、モバイルでも柔らかなブルームを保つ。
  const bloomHorizontalUniforms = {
    uScene: { value: glassCompositeTarget.texture },
    uDirection: { value: new THREE.Vector2(1, 0) },
    uPrefilter: { value: 1 }
  }
  const bloomVerticalUniforms = {
    uScene: { value: bloomTargetA.texture },
    uDirection: { value: new THREE.Vector2(0, 1) },
    uPrefilter: { value: 0 }
  }
  const bloomHorizontalMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: bloomFragmentShader,
    uniforms: bloomHorizontalUniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false
  })
  const bloomVerticalMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: bloomFragmentShader,
    uniforms: bloomVerticalUniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false
  })
  bloomHorizontalScene.add(new THREE.Mesh(passGeometry, bloomHorizontalMaterial))
  bloomVerticalScene.add(new THREE.Mesh(passGeometry, bloomVerticalMaterial))

  // target を入力位置、position を描画位置として分け、速度付きのばね運動でレンズを追従させる。
  const lensTarget = new THREE.Vector2(0.5, 0.5)
  const lensPosition = new THREE.Vector2(0.5, 0.5)
  const lensVelocity = new THREE.Vector2()
  const lensAcceleration = new THREE.Vector2()
  const rippleWorldPosition = new THREE.Vector2()
  const lensUniforms = {
    uScene: { value: waterTarget.texture },
    uTime: { value: 0 },
    uAspect: { value: 1 },
    uLensCenter: { value: lensPosition },
    uLensVelocity: { value: lensVelocity },
    uLensRadius: { value: 0.14 },
    uLensScale: { value: 1 },
    uPress: { value: 0 },
    uWobble: { value: wobbleEnergy },
    uClickAge: { value: 100 },
    uFocus: { value: 0 }
  }
  const lensMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: lensFragmentShader,
    uniforms: lensUniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false
  })
  const lensMesh = new THREE.Mesh(passGeometry, lensMaterial)
  lensScene.add(lensMesh)

  // レンズ合成後の全ハイライトへ同じ光滲みを加え、画面出力時だけ色変換する。
  const finalCompositeMaterial = new THREE.ShaderMaterial({
    vertexShader: passVertexShader,
    fragmentShader: finalCompositeFragmentShader,
    uniforms: {
      uScene: { value: glassCompositeTarget.texture },
      uBloom: { value: bloomTargetB.texture },
      uBloomStrength: { value: 0.62 }
    },
    depthTest: false,
    depthWrite: false,
    toneMapped: true
  })
  finalCompositeScene.add(new THREE.Mesh(passGeometry, finalCompositeMaterial))

  // 白い粒子は一つの Points にまとめ、クリックごとの draw call を増やさない。
  // ParticleStateがシミュレーションの正本で、型付き配列はGPUへ送るフレームスナップショットになる。
  const particleCount = 168
  const particlePositions = new Float32Array(particleCount * 3)
  const particleAlphas = new Float32Array(particleCount)
  const particleSizes = new Float32Array(particleCount)
  const particleGeometry = new THREE.BufferGeometry()
  const particlePositionAttribute = new THREE.BufferAttribute(particlePositions, 3)
  const particleAlphaAttribute = new THREE.BufferAttribute(particleAlphas, 1)
  const particleSizeAttribute = new THREE.BufferAttribute(particleSizes, 1)
  particlePositionAttribute.setUsage(THREE.DynamicDrawUsage)
  particleAlphaAttribute.setUsage(THREE.DynamicDrawUsage)
  particleSizeAttribute.setUsage(THREE.DynamicDrawUsage)
  particleGeometry.setAttribute('position', particlePositionAttribute)
  particleGeometry.setAttribute('aAlpha', particleAlphaAttribute)
  particleGeometry.setAttribute('aSize', particleSizeAttribute)
  const particleMaterial = new THREE.ShaderMaterial({
    vertexShader: particleVertexShader,
    fragmentShader: particleFragmentShader,
    uniforms: {
      uPixelRatio: { value: 1 }
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false
  })
  const particlePoints = new THREE.Points(particleGeometry, particleMaterial)
  particlePoints.frustumCulled = false
  particlePoints.renderOrder = 40
  underwaterScene.add(particlePoints)
  const particles: ParticleState[] = Array.from({ length: particleCount }, (_, index) => {
    particlePositions[index * 3 + 2] = 0.42
    return {
      position: new THREE.Vector2(8, 8),
      velocity: new THREE.Vector2(),
      life: 0,
      maxLife: 1,
      seed: particleRandom(),
      size: 1,
      active: false
    }
  })

  const fishGeometry = new THREE.PlaneGeometry(1, 1)
  // 胴体は全個体で同じ球を共有し、各Group内の非均一スケールで楕円体へ変形する。
  const fishBodyGeometry = new THREE.SphereGeometry(1, 24, 12)
  // 個体も先に固定数だけ確保し、退場・獲得後の非activeスロットをスポーン時に再利用する。
  const fishes: FishState[] = []
  let fishViewportScale = 1

  // 黒い個体を約2割だけ混ぜ、希少さと5点の特別感を残す。
  const createFish = (index: number): FishState => {
    const kind: 0 | 1 = index === 3 || index === 9 || index === 14 ? 1 : 0
    // 小さな幼魚から少し育った個体まで、同じ群れの中にも体格差を持たせる。
    const size = (kind ? 0.038 : 0.034) + seededRandom() * (kind ? 0.021 : 0.018)
    const phase = seededRandom() * Math.PI * 2
    const seed = seededRandom()
    const heading = seededRandom() * Math.PI * 2
    const effectiveSize = size * fishViewportScale
    // 胴体と尾・ヒレで同じ個体状態を参照し、クリックや消滅の同期漏れを防ぐ。
    const sharedUniforms = {
      uTime: { value: 0 },
      uPhase: { value: phase },
      uKind: { value: kind },
      uHit: { value: 0 },
      uSeed: { value: seed },
      uVanish: { value: 0 }
    }
    const material = new THREE.ShaderMaterial({
      vertexShader: passVertexShader,
      fragmentShader: fishFragmentShader,
      uniforms: {
        ...sharedUniforms,
        uSwim: { value: 1 },
        uHeading: { value: heading }
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false
    })
    const bodyMaterial = new THREE.ShaderMaterial({
      vertexShader: fishBodyVertexShader,
      fragmentShader: fishBodyFragmentShader,
      uniforms: sharedUniforms,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.FrontSide,
      toneMapped: false
    })
    const mesh = new THREE.Mesh(fishGeometry, material)
    const bodyMesh = new THREE.Mesh(fishBodyGeometry, bodyMaterial)
    const root = new THREE.Group()
    const position = new THREE.Vector2()
    root.position.set(position.x, position.y, 0.08 + index * 0.003)
    root.rotation.z = heading
    root.scale.setScalar(effectiveSize)
    root.visible = false
    mesh.scale.set(3, 1.55, 1)
    mesh.renderOrder = index * 2 + 1
    // 平面SDFと同じ局所中心へ、厚みを持つ3D胴体を正確に重ねる。
    bodyMesh.position.set(0.08, 0, 0.025)
    bodyMesh.scale.set(1.03, 0.425, 0.34)
    bodyMesh.renderOrder = index * 2 + 2
    root.add(mesh, bodyMesh)
    underwaterScene.add(root)

    return {
      root,
      mesh,
      material,
      bodyMesh,
      bodyMaterial,
      position,
      heading,
      size,
      speed: 0.023 + seededRandom() * 0.016,
      phase,
      seed,
      kind,
      value: kind ? 5 : 1,
      hitEnergy: 0,
      dart: 0,
      nextRipple: 0.45 + seededRandom() * 2.2,
      pace: 0.7 + seededRandom() * 0.5,
      targetPace: 0.7 + seededRandom() * 0.5,
      nextPaceChange: 1 + seededRandom() * 3,
      turnOffset: 0,
      targetTurnOffset: 0,
      nextTurnChange: 1.5 + seededRandom() * 4,
      active: false,
      age: 0,
      lifetime: 42 + seededRandom() * 46,
      leaving: false,
      exitHeading: heading,
      swimTime: phase,
      vanishing: false,
      vanishProgress: 0
    }
  }

  // 2Dの尾・ヒレと3D胴体を一つの生き物として移動・変形させる。
  const syncFishTransform = (
    fish: FishState,
    scaleX = 1,
    scaleY = 1,
    visualHeading = fish.heading
  ) => {
    const effectiveSize = fish.size * fishViewportScale
    fish.root.position.set(fish.position.x, fish.position.y, fish.root.position.z)
    fish.root.rotation.z = visualHeading
    fish.root.scale.set(
      effectiveSize * scaleX,
      effectiveSize * scaleY,
      effectiveSize * Math.sqrt(Math.max(0.01, scaleX * scaleY))
    )
    // 微小なロールとピッチで、泳ぐたびに曲面の反射が自然に移動する。
    fish.bodyMesh.rotation.x = Math.sin(fish.swimTime * 1.7 + fish.phase) * 0.058 * motionAmount
    fish.bodyMesh.rotation.y = Math.sin(fish.swimTime * 0.92 + fish.phase * 1.3) * 0.024 * motionAmount
    fish.material.uniforms.uHeading!.value = visualHeading
  }

  // 共有uniformを一箇所から更新すると、尾・ヒレと胴体の反応が完全に揃う。
  const syncFishUniforms = (fish: FishState, vanish = 0) => {
    fish.material.uniforms.uTime!.value = fish.swimTime
    fish.material.uniforms.uHit!.value = fish.hitEnergy
    fish.material.uniforms.uSwim!.value = fish.pace
    fish.material.uniforms.uVanish!.value = vanish
  }

  const setFishVisible = (fish: FishState, visible: boolean) => {
    fish.root.visible = visible
  }

  const activeFishLimit = () => (width < 640 ? 11 : 15)

  // CSS座標・Three座標・RenderTarget解像度を同じタイミングで更新する。
  const resize = () => {
    const bounds = pond.getBoundingClientRect()
    width = Math.max(1, Math.round(bounds.width))
    height = Math.max(1, Math.round(bounds.height))
    const previousAspect = aspect
    aspect = width / height
    const horizontalScale = aspect / Math.max(previousAspect, 0.001)
    // タッチ端末では長時間鑑賞時の発熱を抑えるため、波紋パスのDPRを低めに保つ。
    const maximumPixelRatio = coarsePointerQuery.matches
      ? 1.25
      : width < 700 || height < 700 ? 1.35 : 1.65
    const preferredPixelRatio = Math.min(window.devicePixelRatio || 1, maximumPixelRatio)
    const pixelBudget = coarsePointerQuery.matches ? 2_400_000 : 3_800_000
    const pixelBudgetRatio = Math.sqrt(pixelBudget / (width * height))
    pixelRatio = Math.min(preferredPixelRatio, Math.max(0.6, pixelBudgetRatio))
    fishViewportScale = width < 640
      ? THREE.MathUtils.clamp(width / 760, 0.48, 0.66)
      : 1

    renderer.setPixelRatio(pixelRatio)
    renderer.setSize(width, height, false)
    const targetWidth = Math.max(1, Math.round(width * pixelRatio))
    const targetHeight = Math.max(1, Math.round(height * pixelRatio))
    underwaterTarget.setSize(targetWidth, targetHeight)
    waterTarget.setSize(targetWidth, targetHeight)
    glassCompositeTarget.setSize(targetWidth, targetHeight)
    // ブルームだけを約3割へ落とし、広い光滲みとGPU負荷の両方を整える。
    const bloomScale = coarsePointerQuery.matches ? 0.28 : 0.32
    const bloomWidth = Math.max(1, Math.round(targetWidth * bloomScale))
    const bloomHeight = Math.max(1, Math.round(targetHeight * bloomScale))
    bloomTargetA.setSize(bloomWidth, bloomHeight)
    bloomTargetB.setSize(bloomWidth, bloomHeight)
    bloomHorizontalUniforms.uDirection.value.set(1 / bloomWidth, 0)
    bloomVerticalUniforms.uDirection.value.set(0, 1 / bloomHeight)
    particleMaterial.uniforms.uPixelRatio!.value = pixelRatio

    underwaterCamera.left = -aspect * 0.5
    underwaterCamera.right = aspect * 0.5
    underwaterCamera.top = 0.5
    underwaterCamera.bottom = -0.5
    underwaterCamera.updateProjectionMatrix()
    backgroundMesh.scale.set(aspect, 1, 1)

    backgroundUniforms.uAspect.value = aspect
    backgroundUniforms.uResolution.value.set(width * pixelRatio, height * pixelRatio)
    waterUniforms.uAspect.value = aspect
    waterUniforms.uResolution.value.set(width, height)
    lensUniforms.uAspect.value = aspect
    const radiusInPixels = Math.min(118, Math.max(70, Math.min(width, height) * 0.14))
    lensUniforms.uLensRadius.value = radiusInPixels / height
    waterUniforms.uLensRadius.value = radiusInPixels / height

    for (const fish of fishes) {
      if (!fish.active || fish.leaving) continue
      const effectiveSize = fish.size * fishViewportScale
      const maxX = Math.max(0.045, aspect * 0.5 - effectiveSize * 1.6)
      const maxY = Math.max(0.25, 0.5 - effectiveSize * 1.6)
      fish.position.x = THREE.MathUtils.clamp(
        fish.position.x * horizontalScale,
        -maxX,
        maxX
      )
      fish.position.y = THREE.MathUtils.clamp(fish.position.y, -maxY, maxY)
      syncFishTransform(fish)
    }
    // アスペクト変更前の座標で生まれた一時エフェクトは位置がずれるため、安全に初期化する。
    if (fishes.length > 0 && Math.abs(horizontalScale - 1) > 0.015) {
      for (const ripple of rippleValues) ripple.set(0.5, 0.5, -100, 0)
      rippleCursor = 0
      for (const particle of particles) particle.active = false
      particleAlphas.fill(0)
      particleAlphaAttribute.needsUpdate = true
    }

    // 狭い画面では、上限を超えたactiveかつ非leavingの個体へ退場フラグを付ける。
    const roamingFish = fishes.filter(fish => fish.active && !fish.leaving)
    for (let index = activeFishLimit(); index < roamingFish.length; index++) {
      const fish = roamingFish[index]!
      fish.leaving = true
      fish.exitHeading = fish.heading
      fish.targetPace = 1.35
    }

    lensTarget.clampScalar(0.04, 0.96)
    lensPosition.clampScalar(0.04, 0.96)
  }

  resize()
  for (let index = 0; index < 16; index++) fishes.push(createFish(index))
  // 群泳計算中に先に更新した個体の影響を受けないよう、フレーム開始時の状態を退避する。
  const fishSnapshotX = new Float32Array(fishes.length)
  const fishSnapshotY = new Float32Array(fishes.length)
  const fishSnapshotHeading = new Float32Array(fishes.length)
  const fishSnapshotActive = new Uint8Array(fishes.length)

  // 残存エネルギーが最小のスロットを選び、強いクリック波紋を途中で消しにくくする。
  const createRipple = (worldPosition: THREE.Vector2, strength: number, elapsed: number) => {
    let candidateIndex = rippleCursor
    let lowestEnergy = Number.POSITIVE_INFINITY
    for (let index = 0; index < rippleValues.length; index++) {
      const candidate = rippleValues[index]!
      const age = elapsed - candidate.z
      const energy = age < 0 || age >= 4.2
        ? -1
        : candidate.w * Math.exp(-age * 0.48)
      if (energy < lowestEnergy) {
        candidateIndex = index
        lowestEnergy = energy
      }
    }
    const ripple = rippleValues[candidateIndex]!
    ripple.set(
      THREE.MathUtils.clamp(worldPosition.x / aspect + 0.5, -0.1, 1.1),
      THREE.MathUtils.clamp(worldPosition.y + 0.5, -0.1, 1.1),
      elapsed,
      strength
    )
    rippleCursor = (candidateIndex + 1) % rippleValues.length
  }

  // 入力位置を湖面上のThree座標へ戻し、魚がいない場所にも波を立てる。
  const createRippleAtUv = (uv: THREE.Vector2, strength: number, elapsed: number) => {
    rippleWorldPosition.set(
      (uv.x - 0.5) * aspect,
      uv.y - 0.5
    )
    createRipple(rippleWorldPosition, strength, elapsed)
  }

  const shortestAngle = (from: number, to: number) => {
    let difference = (to - from + Math.PI) % (Math.PI * 2) - Math.PI
    if (difference < -Math.PI) difference += Math.PI * 2
    return difference
  }

  // 金魚を池の内部、またはHUDを避けた画面外の三辺から自然な向きで登場させる。
  const activateFish = (fish: FishState, fromEdge: boolean) => {
    const margin = fish.size * fishViewportScale * 3.4
    if (fromEdge) {
      // HUDの数字と重なりやすい上辺は避け、左右と下辺から入場させる。
      const edge = Math.floor(seededRandom() * 3)
      if (edge === 0) {
        fish.position.set(-aspect * 0.5 - margin, (seededRandom() - 0.5) * 0.78)
        fish.heading = (seededRandom() - 0.5) * 0.5
      } else if (edge === 1) {
        fish.position.set(aspect * 0.5 + margin, (seededRandom() - 0.5) * 0.78)
        fish.heading = Math.PI + (seededRandom() - 0.5) * 0.5
      } else {
        fish.position.set((seededRandom() - 0.5) * aspect * 0.82, -0.5 - margin)
        fish.heading = Math.PI * 0.5 + (seededRandom() - 0.5) * 0.55
      }
    } else {
      fish.position.set(
        (seededRandom() - 0.5) * Math.max(0.12, aspect * 0.74),
        (seededRandom() - 0.5) * 0.68
      )
      fish.heading = seededRandom() * Math.PI * 2
    }

    fish.active = true
    setFishVisible(fish, true)
    fish.age = 0
    fish.lifetime = 42 + seededRandom() * 46
    fish.leaving = false
    fish.exitHeading = fish.heading
    fish.dart = 0
    fish.hitEnergy = 0
    fish.pace = 0.54 + seededRandom() * 0.62
    fish.targetPace = fish.pace
    fish.nextPaceChange = 0.8 + seededRandom() * 3.6
    fish.turnOffset = 0
    fish.targetTurnOffset = (seededRandom() - 0.5) * 0.16
    fish.nextTurnChange = 1.4 + seededRandom() * 4.2
    fish.nextRipple = 0.7 + seededRandom() * 2.1
    fish.swimTime = fish.phase
    fish.vanishing = false
    fish.vanishProgress = 0
    syncFishTransform(fish)
    syncFishUniforms(fish)
  }

  // 初期密度は控えめにし、数秒後から画面外スポーンが見える余白を残す。
  const initialFishCount = width < 640 ? 7 : 9
  for (let index = 0; index < initialFishCount; index++) {
    const fish = fishes[index]!
    activateFish(fish, false)
    const angle = index * 2.399963 + fish.seed * 0.48
    const radius = 0.23 + (index % 3) * 0.055
    fish.position.set(
      Math.cos(angle) * aspect * radius,
      Math.sin(angle) * radius
    )
    fish.heading = angle + Math.PI * 0.5 + (fish.seed - 0.5) * 0.5
    syncFishTransform(fish)
  }

  // 金魚の輪郭から白い光粒を放ち、泳ぐ向きと水中の風へ流す。
  const spawnParticleBurst = (fish: FishState) => {
    const burstCount = fish.kind ? 34 : 26
    const effectiveSize = fish.size * fishViewportScale
    const forwardX = Math.cos(fish.heading)
    const forwardY = Math.sin(fish.heading)
    const sideX = -forwardY
    const sideY = forwardX

    for (let index = 0; index < burstCount; index++) {
      const particle = particles[particleCursor]!
      particleCursor = (particleCursor + 1) % particles.length
      const along = (particleRandom() - 0.5) * effectiveSize * 2.2
      const across = (particleRandom() - 0.5) * effectiveSize * 0.8
      const spread = (particleRandom() - 0.5) * 0.045
      const flow = 0.008 + particleRandom() * 0.024
      particle.position.set(
        fish.position.x + forwardX * along + sideX * across,
        fish.position.y + forwardY * along + sideY * across
      )
      particle.velocity.set(
        forwardX * flow + sideX * spread + 0.062,
        forwardY * flow + sideY * spread + 0.014 + particleRandom() * 0.012
      )
      particle.maxLife = 2.35 + particleRandom() * 1.5
      particle.life = particle.maxLife
      particle.seed = particleRandom()
      particle.size = 2.4 + particleRandom() * (fish.kind ? 5.2 : 4.2)
      particle.active = true
    }
  }

  const updateParticles = (dt: number, elapsed: number) => {
    for (let index = 0; index < particles.length; index++) {
      const particle = particles[index]!
      if (!particle.active) {
        particleAlphas[index] = 0
        continue
      }

      particle.life -= dt * (0.55 + motionAmount * 0.45)
      if (particle.life <= 0) {
        particle.active = false
        particleAlphas[index] = 0
        continue
      }

      const age = particle.maxLife - particle.life
      const wind = Math.sin(
        elapsed * 1.05 + particle.seed * 17 + particle.position.y * 8.5
      ) * 0.026
      particle.velocity.x += (wind + 0.006) * dt
      particle.velocity.y += (0.008 + Math.cos(elapsed * 0.72 + particle.seed * 9) * 0.006) * dt
      particle.velocity.multiplyScalar(Math.exp(-0.78 * dt))
      particle.position.addScaledVector(particle.velocity, dt)

      const fadeIn = THREE.MathUtils.smoothstep(age, 0, 0.16)
      const fadeOut = Math.pow(THREE.MathUtils.clamp(particle.life / particle.maxLife, 0, 1), 1.55)
      const alpha = fadeIn * fadeOut
      const offset = index * 3
      particlePositions[offset] = particle.position.x
      particlePositions[offset + 1] = particle.position.y
      particleAlphas[index] = alpha
      particleSizes[index] = particle.size * (0.72 + alpha * 0.42)
    }

    // CPUで更新した固定長の粒子バッファを、次の underwaterScene 描画前にGPUへ反映する。
    particlePositionAttribute.needsUpdate = true
    particleAlphaAttribute.needsUpdate = true
    particleSizeAttribute.needsUpdate = true
  }

  // 整列・凝集・分離を弱く合成し、群れながらも個体差のある動きにする。
  const updateFish = (fish: FishState, fishIndex: number, dt: number, elapsed: number) => {
    if (!fish.active) return

    const effectiveSize = fish.size * fishViewportScale
    const maxX = Math.max(0.045, aspect * 0.5 - effectiveSize * 1.6)
    const maxY = Math.max(0.25, 0.5 - effectiveSize * 1.6)
    fish.age += dt * (0.5 + motionAmount * 0.5)

    if (fish.vanishing) {
      // 粒子と同じ流れに少し乗せながら、魚本体を白い砂粒のようにほどいて消す。
      fish.vanishProgress = Math.min(1, fish.vanishProgress + dt / 0.62)
      const dissolveEase = THREE.MathUtils.smoothstep(fish.vanishProgress, 0, 1)
      fish.swimTime += dt * (0.95 + fish.pace * 0.32)
      fish.position.x += (Math.cos(fish.heading) * 0.009 + 0.006) * dt
      fish.position.y += (Math.sin(fish.heading) * 0.006 + 0.004) * dt
      const visualHeading = fish.heading
        + Math.sin(elapsed * 8 + fish.phase) * dissolveEase * 0.045
      syncFishTransform(
        fish,
        1 - dissolveEase * 0.12,
        1 + dissolveEase * 0.08,
        visualHeading
      )
      fish.hitEnergy *= Math.exp(-4.5 * dt)
      syncFishUniforms(fish, dissolveEase)

      if (fish.vanishProgress >= 1) {
        fish.active = false
        setFishVisible(fish, false)
        fish.vanishing = false
        syncFishUniforms(fish)
        // 消えた直後は補充待ちを短くし、画面外から次の個体が現れる流れを見せる。
        nextFishSpawn = Math.min(nextFishSpawn, 0.72 + seededRandom() * 0.58)
      }
      return
    }

    if (!fish.leaving && fish.age > fish.lifetime) {
      fish.leaving = true
      fish.exitHeading = fish.heading + (seededRandom() - 0.5) * 0.38
      fish.targetPace = 1.25 + seededRandom() * 0.35
    }

    let alignmentX = 0
    let alignmentY = 0
    let cohesionX = 0
    let cohesionY = 0
    let separationX = 0
    let separationY = 0
    let neighborCount = 0

    if (!fish.leaving) {
      // 近傍の位置・向きはフレーム開始時のスナップショットから読み、同フレーム内の移動更新による順序依存を抑える。
      for (let neighborIndex = 0; neighborIndex < fishes.length; neighborIndex++) {
        const neighbor = fishes[neighborIndex]!
        if (
          neighborIndex === fishIndex
          || fishSnapshotActive[neighborIndex] === 0
          || neighbor.leaving
          || neighbor.vanishing
        ) continue
        const dx = fishSnapshotX[neighborIndex]! - fishSnapshotX[fishIndex]!
        const dy = fishSnapshotY[neighborIndex]! - fishSnapshotY[fishIndex]!
        const distanceSquared = dx * dx + dy * dy
        if (distanceSquared > 0.115 || distanceSquared < 0.000001) continue
        const distance = Math.sqrt(distanceSquared)
        alignmentX += Math.cos(fishSnapshotHeading[neighborIndex]!)
        alignmentY += Math.sin(fishSnapshotHeading[neighborIndex]!)
        cohesionX += dx
        cohesionY += dy
        if (distance < 0.125) {
          const separationWeight = (0.125 - distance) / 0.125
          separationX -= (dx / distance) * separationWeight
          separationY -= (dy / distance) * separationWeight
        }
        neighborCount++
      }
    }

    const currentX = Math.cos(fish.heading)
    const currentY = Math.sin(fish.heading)
    let desiredX = currentX
    let desiredY = currentY
    if (neighborCount > 0) {
      desiredX += alignmentX / neighborCount * 0.33
        + cohesionX / neighborCount * 0.38
        + separationX * 0.82
      desiredY += alignmentY / neighborCount * 0.33
        + cohesionY / neighborCount * 0.38
        + separationY * 0.82
    }

    fish.nextTurnChange -= dt
    if (fish.nextTurnChange <= 0 && !fish.leaving) {
      // 実際の魚らしく、直進の合間に視線を変える短い旋回を個体ごとに挟む。
      const turnChance = seededRandom()
      fish.targetTurnOffset = turnChance > 0.78
        ? (seededRandom() - 0.5) * 0.72
        : (seededRandom() - 0.5) * 0.30
      fish.nextTurnChange = 1.7 + seededRandom() * 5.2
    }
    fish.turnOffset += (fish.targetTurnOffset - fish.turnOffset)
      * (1 - Math.exp(-0.72 * dt))
    fish.targetTurnOffset *= Math.exp(-0.16 * dt)

    const naturalTurn = Math.sin(elapsed * (0.16 + fish.seed * 0.14) + fish.phase) * 0.085
      + fish.turnOffset
    let targetHeading = Math.atan2(desiredY, desiredX) + naturalTurn
    const edgePressure = Math.max(
      Math.abs(fish.position.x) / maxX,
      Math.abs(fish.position.y) / maxY
    )
    if (fish.leaving) {
      targetHeading = fish.exitHeading
    } else if (edgePressure > 0.78) {
      // 境界直前から中央向きの力を徐々に混ぜ、壁で急反転する不自然さを避ける。
      const returnAngle = Math.atan2(-fish.position.y, -fish.position.x)
      const returnStrength = THREE.MathUtils.smoothstep(edgePressure, 0.78, 1.2)
      targetHeading += shortestAngle(targetHeading, returnAngle) * returnStrength
    }
    fish.heading += shortestAngle(fish.heading, targetHeading)
      * dt
      * (1.0 + fish.pace * 0.72)

    fish.nextPaceChange -= dt
    if (fish.nextPaceChange <= 0 && !fish.leaving) {
      // 休む・巡航する・一気に尾を振る、という三段階の緩急を不規則に選ぶ。
      const paceMood = seededRandom()
      if (paceMood < 0.24) {
        fish.targetPace = 0.16 + seededRandom() * 0.30
        fish.nextPaceChange = 0.9 + seededRandom() * 1.8
      } else if (paceMood > 0.84) {
        fish.targetPace = 1.52 + seededRandom() * 0.58
        fish.nextPaceChange = 0.42 + seededRandom() * 0.72
      } else {
        fish.targetPace = 0.58 + seededRandom() * 0.68
        fish.nextPaceChange = 1.5 + seededRandom() * 4.1
      }
    }
    const paceResponse = fish.targetPace > fish.pace ? 1.85 : 1.05
    fish.pace += (fish.targetPace - fish.pace) * (1 - Math.exp(-paceResponse * dt))
    fish.swimTime += dt * (0.58 + fish.pace * 0.72) * (0.42 + motionAmount * 0.58)

    fish.dart *= Math.exp(-dt * 2.35)
    const swimCadence = 0.76 + Math.sin(elapsed * (1.25 + fish.seed * 0.48) + fish.phase) * 0.24
    const swimSpeed = (fish.speed * fish.pace * swimCadence + fish.dart)
      * (0.32 + motionAmount * 0.68)
    const forwardX = Math.cos(fish.heading)
    const forwardY = Math.sin(fish.heading)
    const sideDrift = Math.sin(fish.swimTime * 1.35 + fish.phase * 0.7)
      * swimSpeed * 0.085
    fish.position.x += (forwardX * swimSpeed - forwardY * sideDrift) * dt
    fish.position.y += (forwardY * swimSpeed + forwardX * sideDrift) * dt

    if (
      fish.leaving
      && (
        Math.abs(fish.position.x) > aspect * 0.5 + effectiveSize * 4.5
        || Math.abs(fish.position.y) > 0.5 + effectiveSize * 4.5
      )
    ) {
      fish.active = false
      setFishVisible(fish, false)
      return
    }

    fish.hitEnergy *= Math.exp(-dt * 4.5)
    const hitRipple = fish.hitEnergy * Math.sin(elapsed * 18 + fish.phase)
    syncFishTransform(
      fish,
      1 + hitRipple * 0.075,
      1 - hitRipple * 0.052
    )
    syncFishUniforms(fish)

    fish.nextRipple -= dt * (0.45 + motionAmount * 0.55)
    if (fish.nextRipple <= 0) {
      rippleWorldPosition.set(
        fish.position.x - Math.cos(fish.heading) * effectiveSize * 1.02,
        fish.position.y - Math.sin(fish.heading) * effectiveSize * 1.02
      )
      createRipple(rippleWorldPosition, 0.105 + swimSpeed * 2.15, elapsed)
      fish.nextRipple = 1.65 + fish.seed * 1.35 + seededRandom() * 0.95
    }
  }

  // DOMの左上原点座標を、シェーダーと同じ左下原点の0〜1 UVへ変換する。
  const pointerToUv = (clientX: number, clientY: number, target = new THREE.Vector2()) => {
    const bounds = canvas.getBoundingClientRect()
    target.set(
      THREE.MathUtils.clamp((clientX - bounds.left) / bounds.width, 0, 1),
      THREE.MathUtils.clamp(1 - (clientY - bounds.top) / bounds.height, 0, 1)
    )
    return target
  }

  // 魚の向きへ座標を戻して楕円判定し、重なった場合は正規化楕円距離が最小の一匹を選ぶ。
  const findFishAtUv = (uv: THREE.Vector2) => {
    const worldX = (uv.x - 0.5) * aspect
    const worldY = uv.y - 0.5
    let closest: FishState | null = null
    let closestDistance = Number.POSITIVE_INFINITY

    for (const fish of fishes) {
      if (!fish.active || !fish.root.visible || fish.vanishing) continue
      const effectiveSize = fish.size * fishViewportScale
      // 見た目は小さくしても、指で押しやすい最小ヒット領域は維持する。
      const hitSize = Math.max(effectiveSize * 1.2, 18 / height)
      const dx = worldX - fish.position.x
      const dy = worldY - fish.position.y
      const cosine = Math.cos(-fish.heading)
      const sine = Math.sin(-fish.heading)
      const localX = cosine * dx - sine * dy
      const localY = sine * dx + cosine * dy
      const ellipseDistance =
        (localX * localX) / (hitSize * hitSize * 1.72)
        + (localY * localY) / (hitSize * hitSize * 0.56)

      if (ellipseDistance < 1 && ellipseDistance < closestDistance) {
        closest = fish
        closestDistance = ellipseDistance
      }
    }
    return closest
  }

  const pressLens = (elapsed: number) => {
    pressActive = true
    lensScale = Math.min(lensScale, 0.865)
    lensScaleVelocity -= 1.55
    wobbleEnergy = Math.max(wobbleEnergy, 1)
    clickTime = elapsed
  }

  const releaseLens = () => {
    pressActive = false
    lensScaleVelocity += 4.75
  }

  const collectFish = (fish: FishState, elapsed: number) => {
    // 消滅中の個体は再度得点できないようにし、1クリックを1回だけ確定する。
    if (!fish.active || fish.vanishing) return
    score.value += fish.value
    pulseScore()
    spawnParticleBurst(fish)
    fish.hitEnergy = 1
    fish.material.uniforms.uHit!.value = 1
    fish.vanishing = true
    fish.vanishProgress = 0
    fish.leaving = false
    fish.targetPace = Math.max(fish.targetPace, fish.kind ? 1.46 : 1.28)
    fish.heading += (seededRandom() - 0.5) * 0.32
    createRipple(fish.position, fish.kind ? 1.04 : 0.76, elapsed)
  }

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' && activePointerId !== event.pointerId) return
    pointerToUv(event.clientX, event.clientY, lensTarget)
    if (activePointerId === event.pointerId) {
      pointerTravel = Math.max(
        pointerTravel,
        Math.hypot(
          event.clientX - pointerDownPosition.x,
          event.clientY - pointerDownPosition.y
        )
      )
    }
  }

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return
    if (activePointerId !== null) return
    event.preventDefault()
    canvas.focus({ preventScroll: true })
    keyboardFocus = 0
    activePointerId = event.pointerId
    pointerDownPosition.set(event.clientX, event.clientY)
    pointerTravel = 0
    pointerToUv(event.clientX, event.clientY, lensTarget)
    // 押下時の候補を保持し、ばねで動き続けるレンズ位置が判定結果を変えないようにする。
    pendingFish = findFishAtUv(event.pointerType === 'mouse' ? lensPosition : lensTarget)
    const elapsed = (performance.now() - startTime) / 1000
    pressLens(elapsed)
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // ブラウザー側で先に入力が破棄された場合はキャプチャに失敗しても問題ない。
    }
  }

  const onPointerUp = (event: PointerEvent) => {
    if (activePointerId !== event.pointerId) return
    event.preventDefault()
    pointerToUv(event.clientX, event.clientY, lensTarget)
    pointerTravel = Math.max(
      pointerTravel,
      Math.hypot(
        event.clientX - pointerDownPosition.x,
        event.clientY - pointerDownPosition.y
      )
    )
    releaseLens()
    const elapsed = (performance.now() - startTime) / 1000
    // pointerupまでの最大移動量が閾値以内の場合だけ、魚の獲得または波紋を確定する。
    const tapThreshold = event.pointerType === 'touch' ? 13 : 8
    if (pointerTravel <= tapThreshold) {
      const hitPosition = event.pointerType === 'mouse' ? lensPosition : lensTarget
      const fish = pendingFish ?? findFishAtUv(hitPosition)
      if (fish) collectFish(fish, elapsed)
      else createRippleAtUv(hitPosition, 0.68, elapsed)
    }
    pendingFish = null
    activePointerId = null
    try {
      canvas.releasePointerCapture(event.pointerId)
    } catch {
      // pointerup より前にブラウザーが解放している場合がある。
    }
  }

  function resetActiveInteraction() {
    if (activePointerId === null) return
    releaseLens()
    pendingFish = null
    activePointerId = null
  }

  const onPointerCancel = (event: PointerEvent) => {
    if (activePointerId !== event.pointerId) return
    resetActiveInteraction()
  }

  const onLostPointerCapture = (event: PointerEvent) => {
    if (activePointerId !== event.pointerId) return
    resetActiveInteraction()
  }

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault()
  }

  // キーボードでは矢印でレンズ目標を移動し、Enter/Spaceをポインターのタップと同じ処理へ合流させる。
  const onKeyDown = (event: KeyboardEvent) => {
    const horizontalStep = 26 / width
    const verticalStep = 26 / height
    let handled = true
    if (event.key === 'ArrowLeft') lensTarget.x -= horizontalStep
    else if (event.key === 'ArrowRight') lensTarget.x += horizontalStep
    else if (event.key === 'ArrowUp') lensTarget.y += verticalStep
    else if (event.key === 'ArrowDown') lensTarget.y -= verticalStep
    else if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
      const elapsed = (performance.now() - startTime) / 1000
      pressLens(elapsed)
      const fish = findFishAtUv(lensPosition)
      if (fish) collectFish(fish, elapsed)
      else createRippleAtUv(lensPosition, 0.68, elapsed)
      if (keyboardReleaseTimer) clearTimeout(keyboardReleaseTimer)
      keyboardReleaseTimer = setTimeout(releaseLens, 120)
    } else handled = false

    if (handled) {
      event.preventDefault()
      keyboardFocus = 1
      lensTarget.clampScalar(0.03, 0.97)
    }
  }

  const onCanvasBlur = () => {
    keyboardFocus = 0
  }

  const onWindowBlur = () => {
    resetActiveInteraction()
  }

  // 非表示中はシミュレーションを進めず、復帰時の大きなdtや押下状態の取り残しを防ぐ。
  const onVisibilityChange = () => {
    isDocumentHidden = document.hidden
    if (isDocumentHidden) resetActiveInteraction()
    lastFrame = performance.now()
  }

  // WebGLコンテキスト喪失中は描画を止め、ブラウザーによる復元後に同じループを再開する。
  const onContextLost = (event: Event) => {
    event.preventDefault()
    isContextLost = true
  }

  const onContextRestored = () => {
    isContextLost = false
    lastFrame = performance.now()
  }

  const onReducedMotionChange = (event: MediaQueryListEvent) => {
    motionAmount = event.matches ? 0.38 : 1
    waterUniforms.uMotion.value = motionAmount
  }

  // Canvas外でpointerupになった場合も完了できるよう、windowにも終了イベントを登録する。
  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(pond)
  canvas.addEventListener('pointermove', onPointerMove, { passive: true })
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerCancel)
  canvas.addEventListener('lostpointercapture', onLostPointerCapture)
  canvas.addEventListener('contextmenu', onContextMenu)
  canvas.addEventListener('keydown', onKeyDown)
  canvas.addEventListener('blur', onCanvasBlur)
  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerCancel)
  window.addEventListener('blur', onWindowBlur)
  document.addEventListener('visibilitychange', onVisibilityChange)
  reducedMotionQuery.addEventListener('change', onReducedMotionChange)

  const animate = (now: number) => {
    animationFrame = requestAnimationFrame(animate)
    if (isDocumentHidden || isContextLost) return

    // フレーム落ち後も物理が飛びすぎないよう、1ステップの経過時間を上限50msに丸める。
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000))
    lastFrame = now
    const elapsed = (now - startTime) / 1000

    lensAcceleration.copy(lensTarget).sub(lensPosition).multiplyScalar(116)
    lensVelocity.addScaledVector(lensAcceleration, dt)
    lensVelocity.multiplyScalar(Math.exp(-18.2 * dt))
    lensPosition.addScaledVector(lensVelocity, dt)

    const scaleAcceleration = (1 - lensScale) * 58 - lensScaleVelocity * 9.4
    lensScaleVelocity += scaleAcceleration * dt
    lensScale += lensScaleVelocity * dt
    lensScale = THREE.MathUtils.clamp(lensScale, 0.82, 1.13)
    pressMix += ((pressActive ? 1 : 0) - pressMix) * (1 - Math.exp(-18 * dt))
    wobbleEnergy *= Math.exp(-2.45 * dt)
    wobbleEnergy = Math.max(0.055, wobbleEnergy)

    // 全個体の同一時刻スナップショットから群泳力を計算し、配列順の偏りを防ぐ。
    for (let index = 0; index < fishes.length; index++) {
      const fish = fishes[index]!
      fishSnapshotX[index] = fish.position.x
      fishSnapshotY[index] = fish.position.y
      fishSnapshotHeading[index] = fish.heading
      // 消滅中の個体は群れから外し、周囲が空いた場所へ自然に広がれるようにする。
      fishSnapshotActive[index] = Number(fish.active && !fish.vanishing)
    }
    for (let index = 0; index < fishes.length; index++) {
      updateFish(fishes[index]!, index, dt, elapsed)
    }

    // 画面内の上限に余白があるときだけ、未使用個体を縁の外から追加する。
    nextFishSpawn -= dt * (0.55 + motionAmount * 0.45)
    if (nextFishSpawn <= 0) {
      const activeCount = fishes.reduce((count, fish) => count + Number(fish.active), 0)
      if (activeCount < activeFishLimit()) {
        const sleepingFish = fishes.find(fish => !fish.active)
        if (sleepingFish) activateFish(sleepingFish, true)
        nextFishSpawn = 4.4 + seededRandom() * 4.6
      } else {
        nextFishSpawn = 2.4
      }
    }
    updateParticles(dt, elapsed)

    // CPUシミュレーションの結果を各パスのuniformへ揃えてから、同じフレームを描画する。
    backgroundUniforms.uTime.value = elapsed * motionAmount
    waterUniforms.uTime.value = elapsed
    waterUniforms.uMotion.value = motionAmount
    waterUniforms.uLensCenter.value.copy(lensPosition)
    waterUniforms.uLensVelocity.value.copy(lensVelocity)
    waterUniforms.uLensScale.value = lensScale
    waterUniforms.uLensPress.value = pressMix
    waterUniforms.uLensWobble.value = wobbleEnergy
    lensUniforms.uTime.value = elapsed
    lensUniforms.uLensScale.value = lensScale
    lensUniforms.uPress.value = pressMix
    lensUniforms.uWobble.value = wobbleEnergy
    lensUniforms.uClickAge.value = elapsed - clickTime
    lensUniforms.uFocus.value += (keyboardFocus - lensUniforms.uFocus.value)
      * (1 - Math.exp(-9 * dt))

    // 前段の出力テクスチャを次段が読むため、初期化時に定義した順序を崩さない。
    renderer.setRenderTarget(underwaterTarget)
    renderer.render(underwaterScene, underwaterCamera)
    renderer.setRenderTarget(waterTarget)
    renderer.render(waterScene, passCamera)
    renderer.setRenderTarget(glassCompositeTarget)
    renderer.render(lensScene, passCamera)
    renderer.setRenderTarget(bloomTargetA)
    renderer.render(bloomHorizontalScene, passCamera)
    renderer.setRenderTarget(bloomTargetB)
    renderer.render(bloomVerticalScene, passCamera)
    renderer.setRenderTarget(null)
    renderer.render(finalCompositeScene, passCamera)
  }

  animationFrame = requestAnimationFrame(animate)

  teardownExperience = () => {
    // 再描画と外部コールバックを先に止めてから、参照されなくなったGPU資源を解放する。
    cancelAnimationFrame(animationFrame)
    resizeObserver.disconnect()
    canvas.removeEventListener('pointermove', onPointerMove)
    canvas.removeEventListener('pointerdown', onPointerDown)
    canvas.removeEventListener('pointerup', onPointerUp)
    canvas.removeEventListener('pointercancel', onPointerCancel)
    canvas.removeEventListener('lostpointercapture', onLostPointerCapture)
    canvas.removeEventListener('contextmenu', onContextMenu)
    canvas.removeEventListener('keydown', onKeyDown)
    canvas.removeEventListener('blur', onCanvasBlur)
    canvas.removeEventListener('webglcontextlost', onContextLost)
    canvas.removeEventListener('webglcontextrestored', onContextRestored)
    window.removeEventListener('pointerup', onPointerUp)
    window.removeEventListener('pointercancel', onPointerCancel)
    window.removeEventListener('blur', onWindowBlur)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    reducedMotionQuery.removeEventListener('change', onReducedMotionChange)
    if (keyboardReleaseTimer) clearTimeout(keyboardReleaseTimer)
    // GPU上に確保した個体・粒子・全画面パスの資源を明示的に解放する。
    for (const fish of fishes) {
      fish.material.dispose()
      fish.bodyMaterial.dispose()
    }
    fishGeometry.dispose()
    fishBodyGeometry.dispose()
    particleGeometry.dispose()
    particleMaterial.dispose()
    passGeometry.dispose()
    backgroundGeometry.dispose()
    backgroundMaterial.dispose()
    waterMaterial.dispose()
    bloomHorizontalMaterial.dispose()
    bloomVerticalMaterial.dispose()
    lensMaterial.dispose()
    finalCompositeMaterial.dispose()
    underwaterTarget.dispose()
    waterTarget.dispose()
    glassCompositeTarget.dispose()
    bloomTargetA.dispose()
    bloomTargetB.dispose()
    renderer.dispose()
  }
})

onBeforeUnmount(() => {
  teardownExperience?.()
  if (clockTimer) clearInterval(clockTimer)
  if (scorePulseTimer) clearTimeout(scorePulseTimer)
})
</script>

<template>
  <main ref="pondRef" class="pond">
    <!-- WebGL表示面をフォーカス可能にし、ポインターとキーボードの入力先を一つにまとめる。 -->
    <canvas
      ref="canvasRef"
      class="pond__canvas"
      tabindex="0"
      role="application"
      aria-label="水面を泳ぐ金魚。ポインターでレンズを動かし、金魚を押すとポイントが増えます。矢印キーと Enter キーでも操作できます。"
    />

    <!-- HUDはDOMで重ね、WebGLの解像度に左右されない文字品質と読み上げ情報を保つ。 -->
    <output
      class="glass-hud glass-hud--score"
      :class="{ 'glass-hud--pulse': scorePulse }"
      :data-text="displayScore"
      :aria-label="`ポイント ${score}`"
    >
      {{ displayScore }}
    </output>

    <time
      class="glass-hud glass-hud--clock"
      :datetime="timeText"
      :data-text="timeText"
      role="timer"
      :aria-label="`現在時刻 ${timeText}`"
    >
      {{ timeText }}
    </time>

    <!-- 見た目のアニメーションとは別に、得点更新を支援技術へ通知する。 -->
    <span class="sr-only" role="status" aria-live="polite">ポイント {{ score }}</span>
  </main>
</template>

<style scoped>
:global(*) {
  box-sizing: border-box;
}

/* ルート要素をビューポート寸法に揃え、スクロールやブラウザー既定の余白を入力座標へ混ぜない。 */
:global(html),
:global(body),
:global(#__nuxt) {
  width: 100%;
  height: 100%;
  margin: 0;
  overflow: hidden;
  overscroll-behavior: none;
  background: #856138;
}

:global(body) {
  color: #473a2d;
  font-family:
    ui-rounded,
    "SF Pro Rounded",
    "Hiragino Maru Gothic ProN",
    "Yu Gothic",
    system-ui,
    sans-serif;
  -webkit-font-smoothing: antialiased;
}

.pond {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  isolation: isolate;
  background: #856138;
  user-select: none;
  -webkit-user-select: none;
}

.pond__canvas {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  outline: 0;
  touch-action: none;
  -webkit-tap-highlight-color: transparent;
}

.glass-hud {
  position: absolute;
  z-index: 2;
  top: max(22px, calc(env(safe-area-inset-top) + 14px));
  display: block;
  min-width: 0;
  height: auto;
  overflow: visible;
  padding: 0;
  border: 0;
  color: rgb(255 255 255 / 78%);
  background: linear-gradient(
    180deg,
    rgb(255 255 255 / 74%) 0%,
    rgb(255 255 255 / 38%) 39%,
    rgb(185 218 224 / 24%) 67%,
    rgb(255 255 255 / 58%) 100%
  );
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  filter:
    drop-shadow(-0.7px 0 0.45px rgb(255 111 91 / 24%))
    drop-shadow(0.7px 0 0.45px rgb(77 154 255 / 25%))
    drop-shadow(0 1px 0.7px rgb(255 255 255 / 72%))
    drop-shadow(0 5px 12px rgb(49 34 21 / 34%));
  font-family:
    "SF Pro Display",
    "SF Pro Rounded",
    ui-rounded,
    system-ui,
    sans-serif;
  font-weight: 520;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.045em;
  line-height: 0.9;
  white-space: nowrap;
  pointer-events: none;
  transform-origin: center;
  transform: translateZ(0);
}

/* 同じ文字を疑似要素で重ね、輪郭の反射と上面のハイライトを別レイヤーとして作る。 */
.glass-hud::before,
.glass-hud::after {
  position: absolute;
  inset: 0;
  content: attr(data-text);
  pointer-events: none;
}

.glass-hud::before {
  color: transparent;
  -webkit-text-stroke: 0.55px rgb(255 255 255 / 31%);
  opacity: 0.74;
}

.glass-hud::after {
  color: rgb(255 255 255 / 13%);
  clip-path: inset(0 0 57% 0);
  transform: translateY(-0.7px);
  mix-blend-mode: screen;
}

.glass-hud--score {
  left: max(22px, calc(env(safe-area-inset-left) + 14px));
  font-size: clamp(2rem, 4.6vw, 3.35rem);
}

.glass-hud--clock {
  right: max(22px, calc(env(safe-area-inset-right) + 14px));
  font-size: clamp(2.25rem, 5.2vw, 3.9rem);
}

.glass-hud--pulse {
  animation: score-mochi 560ms cubic-bezier(0.2, 0.82, 0.25, 1);
}

/* レイアウトや見た目には出さず、ライブリージョンだけを読み上げ可能に保つ。 */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  clip-path: inset(50%);
  white-space: nowrap;
}

@keyframes score-mochi {
  0% {
    transform: scale(1);
  }
  28% {
    transform: scale(0.91, 1.08);
  }
  55% {
    transform: scale(1.08, 0.96);
  }
  78% {
    transform: scale(0.985, 1.015);
  }
  100% {
    transform: scale(1);
  }
}

@media (pointer: fine) {
  .pond__canvas {
    /* 精密ポインターではOSカーソルを隠し、シェーダーのレンズを操作位置として見せる。 */
    cursor: none;
  }
}

@media (max-width: 600px) {
  .glass-hud {
    top: max(15px, calc(env(safe-area-inset-top) + 10px));
  }

  .glass-hud--score {
    left: max(15px, calc(env(safe-area-inset-left) + 10px));
    font-size: clamp(1.65rem, 8.3vw, 2.4rem);
  }

  .glass-hud--clock {
    right: max(15px, calc(env(safe-area-inset-right) + 10px));
    font-size: clamp(1.8rem, 9vw, 2.65rem);
  }
}

@media (prefers-reduced-motion: reduce) {
  .glass-hud--pulse {
    animation-duration: 240ms;
  }
}
</style>
