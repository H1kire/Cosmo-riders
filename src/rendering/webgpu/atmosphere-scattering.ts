/**
 * Фізичні функції розсіювання атмосфери для активного WebGPU-рендерера.
 * Усі відстані в WGSL нормалізовані на середній радіус планети.
 */
export function rayleighPhase(cosine: number): number {
  const c = Math.max(-1, Math.min(1, cosine));
  return 3 / (16 * Math.PI) * (1 + c * c);
}

export function miePhase(cosine: number, anisotropy: number): number {
  const c = Math.max(-1, Math.min(1, cosine));
  const g = Math.max(-0.95, Math.min(0.95, anisotropy));
  const denominator = Math.max(1e-6, 1 + g * g - 2 * g * c);
  return (1 - g * g) / (4 * Math.PI * Math.pow(denominator, 1.5));
}

/** Visible fraction of a finite solar disc after occultation by a circular body. */
export function angularDiskVisibility(
  sourceAngularRadius: number,
  occluderAngularRadius: number,
  separation: number
): number {
  if (![sourceAngularRadius, occluderAngularRadius, separation].every(Number.isFinite)) return 0;
  const source = Math.max(1e-7, Math.min(Math.PI * 0.5, sourceAngularRadius));
  const occluder = Math.max(0, Math.min(Math.PI * 0.5, occluderAngularRadius));
  const distance = Math.max(0, Math.min(Math.PI, separation));
  if (distance >= source + occluder) return 1;
  if (distance <= Math.abs(occluder - source)) {
    return occluder >= source ? 0 : Math.max(0, 1 - (occluder * occluder) / (source * source));
  }
  const x = Math.max(-1, Math.min(1, (distance * distance + source * source - occluder * occluder) / (2 * distance * source)));
  const y = Math.max(-1, Math.min(1, (distance * distance + occluder * occluder - source * source) / (2 * distance * occluder)));
  const radicand = Math.max(0, (-distance + source + occluder) * (distance + source - occluder) * (distance - source + occluder) * (distance + source + occluder));
  const overlap = source * source * Math.acos(x) + occluder * occluder * Math.acos(y) - 0.5 * Math.sqrt(radicand);
  return Math.max(0, Math.min(1, 1 - overlap / (Math.PI * source * source)));
}

export function exponentialDensity(altitudeM: number, scaleHeightM: number): number {
  if (!Number.isFinite(altitudeM) || !Number.isFinite(scaleHeightM) || scaleHeightM <= 0) return 0;
  return Math.exp(-Math.max(0, altitudeM) / scaleHeightM);
}

export function atmosphereScaleHeightRatio(scaleHeightM: number, radiusM: number): number {
  if (!Number.isFinite(scaleHeightM) || !Number.isFinite(radiusM) || scaleHeightM <= 0 || radiusM <= 0) {
    throw new RangeError('Atmosphere scale height and body radius must be positive finite values.');
  }
  return Math.max(1e-6, Math.min(0.25, scaleHeightM / radiusM));
}

export const WEBGPU_ATMOSPHERE_WGSL = `
fn rayleighPhase(cosine: f32) -> f32 {
  return 3.0 / (16.0 * 3.14159265) * (1.0 + cosine * cosine);
}

fn miePhase(cosine: f32, anisotropy: f32) -> f32 {
  let g = clamp(anisotropy, -0.95, 0.95);
  let denominator = max(0.000001, 1.0 + g * g - 2.0 * g * cosine);
  return (1.0 - g * g) / (4.0 * 3.14159265 * pow(denominator, 1.5));
}

fn atmosphereDensity(altitude: f32, scaleHeight: f32) -> f32 {
  return exp(-max(0.0, altitude) / max(scaleHeight, 0.000001));
}


fn aerosolLayerDensity(layerIndex: u32, altitudeRatio: f32, radialDirection: vec3<f32>) -> f32 {
  let geometry = body.effectParams[layerIndex * 3u];
  let optical = body.effectParams[layerIndex * 3u + 1u];
  let tint = body.effectParams[layerIndex * 3u + 2u];
  if (optical.x <= 0.0 || altitudeRatio < geometry.x || altitudeRatio > geometry.y) { return 0.0; }
  let edgeWidth = max(0.0000001, min((geometry.y - geometry.x) * 0.2, geometry.z * 0.35));
  let fromBase = smoothstep(0.0, edgeWidth, altitudeRatio - geometry.x);
  let fromTop = smoothstep(0.0, edgeWidth, geometry.y - altitudeRatio);
  let latitude = clamp(radialDirection.y, -1.0, 1.0);
  let longitude = atan2(radialDirection.z, radialDirection.x);
  let latitudePattern = 1.0 + clamp(geometry.w, -0.75, 0.75) * (1.5 * latitude * latitude - 0.5);
  let longitudePattern = 1.0 + clamp(optical.w, -0.75, 0.75) * sin(longitude + tint.w + 2.0 * latitude);
  let spatialDensity = clamp(latitudePattern * longitudePattern, 0.15, 1.85);
  return exp(-max(0.0, altitudeRatio - geometry.x) / max(geometry.z, 0.0000001)) * fromBase * fromTop * spatialDensity;
}

fn raySphereInterval(origin: vec3<f32>, direction: vec3<f32>, radius: f32) -> vec2<f32> {
  let b = dot(origin, direction);
  let c = dot(origin, origin) - radius * radius;
  let discriminant = b * b - c;
  if (discriminant < 0.0) { return vec2<f32>(-1.0, -1.0); }
  let root = sqrt(max(0.0, discriminant));
  return vec2<f32>(-b - root, -b + root);
}

fn atmosphereScattering(worldPosition: vec3<f32>, worldNormal: vec3<f32>) -> vec4<f32> {
  let center = body.model[3].xyz;
  let atmosphereRatio = clamp(body.material.z, 0.00001, 0.25);
  let outerRadius = max(length(body.model[0].xyz), 0.0000001);
  // Shell-модель уже масштабована до зовнішнього радіуса; відновлюємо радіус поверхні.
  let planetRadius = outerRadius / (1.0 + atmosphereRatio);
  let cameraOffset = body.cameraPosition.xyz - center;
  let viewRay = normalize(worldPosition - body.cameraPosition.xyz);

  // Малюємо лише ближню оболонку: задня половина не повинна подвоювати яскравість.
  if (dot(normalize(worldNormal), viewRay) > 0.001) { return vec4<f32>(0.0); }

  let outerInterval = raySphereInterval(cameraOffset, viewRay, outerRadius);
  if (outerInterval.y <= 0.0) { return vec4<f32>(0.0); }
  let startDistance = max(0.0, outerInterval.x);
  let groundInterval = raySphereInterval(cameraOffset, viewRay, planetRadius);
  var endDistance = outerInterval.y;
  if (groundInterval.x > startDistance) { endDistance = min(endDistance, groundInterval.x); }
  let pathLength = max(0.0, endDistance - startDistance);
  if (pathLength <= 0.0000001) { return vec4<f32>(0.0); }

  let rayleighScale = planetRadius * clamp(body.surfaceParams.y, 0.000001, 0.25);
  let mieScale = planetRadius * clamp(body.surfaceParams.z, 0.000001, 0.25);
  let samples = u32(clamp(body.surfaceParams.w, 2.0, 16.0));
  let stepLength = pathLength / f32(samples);
  let lightDirection = normalize(body.sunPosition.xyz - center);
  let cosineAngle = clamp(dot(viewRay, lightDirection), -1.0, 1.0);
  let phaseR = rayleighPhase(cosineAngle);
  let phaseM = miePhase(cosineAngle, body.surfaceParams.x);
  let spectralTint = clamp(body.color.rgb, vec3<f32>(0.02), vec3<f32>(1.0));
  let betaR = vec3<f32>(0.006, 0.018, 0.055) * spectralTint;
  let betaM = vec3<f32>(0.018, 0.016, 0.013) * max(0.0, body.material.w);

  var viewDepthR = 0.0;
  var viewDepthM = 0.0;
  var aerosolViewDepth = vec3<f32>(0.0);
  var radiance = vec3<f32>(0.0);
  for (var index = 0u; index < 16u; index = index + 1u) {
    if (index >= samples) { break; }
    let distanceAlong = startDistance + (f32(index) + 0.5) * stepLength;
    let samplePosition = body.cameraPosition.xyz + viewRay * distanceAlong;
    let altitude = max(0.0, length(samplePosition - center) - planetRadius);
    let densityR = atmosphereDensity(altitude, rayleighScale);
    let densityM = atmosphereDensity(altitude, mieScale);
    viewDepthR += densityR * stepLength / planetRadius;
    viewDepthM += densityM * stepLength / planetRadius;
    var aerosolExtinction = vec3<f32>(0.0);
    var aerosolScattering = vec3<f32>(0.0);
    var aerosolIsotropicScattering = vec3<f32>(0.0);
    for (var aerosolIndex = 0u; aerosolIndex < 4u; aerosolIndex = aerosolIndex + 1u) {
      let density = aerosolLayerDensity(aerosolIndex, altitude / planetRadius, normalize(samplePosition - center));
      let optical = body.effectParams[aerosolIndex * 3u + 1u];
      let tint = body.effectParams[aerosolIndex * 3u + 2u].rgb;
      aerosolExtinction += tint * optical.x * density;
      aerosolScattering += tint * optical.x * clamp(optical.y, 0.0, 1.0) * density * miePhase(cosineAngle, optical.z);
      aerosolIsotropicScattering += tint * optical.x * clamp(optical.y, 0.0, 1.0) * density / (4.0 * 3.14159265);
    }
    aerosolViewDepth += aerosolExtinction * (stepLength / planetRadius);

    let toSun = body.sunPosition.xyz - samplePosition;
    let sunDistance = length(toSun);
    let sunDirection = toSun / max(sunDistance, 0.0000001);
    // Treat the planet as an extended occulting disc rather than a binary point-ray blocker.
    // This preserves partial sunlight while the stellar disc crosses the atmospheric horizon.
    let sampleRadius = length(samplePosition - center);
    let toPlanetDirection = normalize(center - samplePosition);
    let planetAngularRadius = asin(clamp(planetRadius / max(sampleRadius, planetRadius + 0.000001), 0.0, 0.999999));
    let sunAngularRadius = asin(clamp(body.lighting.z / max(sunDistance, 0.000001), 0.0, 0.999999));
    let planetSeparation = acos(clamp(dot(sunDirection, toPlanetDirection), -1.0, 1.0));
    var sunlightVisibility = 1.0 - angularDiskOverlap(sunAngularRadius, planetAngularRadius, planetSeparation);
    sunlightVisibility *= surfaceShadowVisibility(samplePosition);

    // Чотири кроки оцінюють оптичну товщу на шляху сонячного променя.
    let sunInterval = raySphereInterval(samplePosition - center, sunDirection, outerRadius);
    let sunEnd = max(0.0, sunInterval.y);
    var sunDepthR = 0.0;
    var sunDepthM = 0.0;
    var aerosolSunDepth = vec3<f32>(0.0);
    for (var lightStep = 0u; lightStep < 4u; lightStep = lightStep + 1u) {
      let lightDistance = (f32(lightStep) + 0.5) * sunEnd / 4.0;
      let lightPosition = samplePosition + sunDirection * lightDistance;
      let lightAltitude = max(0.0, length(lightPosition - center) - planetRadius);
      sunDepthR += atmosphereDensity(lightAltitude, rayleighScale) * sunEnd / (4.0 * planetRadius);
      sunDepthM += atmosphereDensity(lightAltitude, mieScale) * sunEnd / (4.0 * planetRadius);
      var lightAerosolExtinction = vec3<f32>(0.0);
      for (var aerosolIndex = 0u; aerosolIndex < 4u; aerosolIndex = aerosolIndex + 1u) {
        let density = aerosolLayerDensity(aerosolIndex, lightAltitude / planetRadius, normalize(lightPosition - center));
        let optical = body.effectParams[aerosolIndex * 3u + 1u];
        let tint = body.effectParams[aerosolIndex * 3u + 2u].rgb;
        lightAerosolExtinction += tint * optical.x * density;
      }
      aerosolSunDepth += lightAerosolExtinction * (sunEnd / (4.0 * planetRadius));
    }

    let transmittance = exp(-betaR * (viewDepthR + sunDepthR) - betaM * (viewDepthM + sunDepthM) - aerosolViewDepth - aerosolSunDepth);
    let directSource = betaR * densityR * phaseR + betaM * densityM * phaseM + aerosolScattering;
    // A bounded second-order scattering fill approximates light redirected by
    // neighbouring atmospheric particles without another raymarch.
    let accumulatedOpticalDepth = max(0.0, viewDepthR + viewDepthM + dot(aerosolViewDepth, vec3<f32>(0.3333333)));
    let multipleScatterWeight = (1.0 - exp(-min(accumulatedOpticalDepth, 4.0))) * 0.16;
    let isotropicScattering = (betaR * densityR + betaM * densityM) / (4.0 * 3.14159265) + aerosolIsotropicScattering;
    let source = directSource + isotropicScattering * multipleScatterWeight;
    radiance += source * transmittance * sunlightVisibility * (stepLength / planetRadius);
  }

  let intensity = max(0.0, body.material.y);
  let solarIrradiance = max(body.lighting.x, 0.0);
  let color = radiance * intensity * solarIrradiance * 18.0;
  let optical = dot(radiance, vec3<f32>(0.2126, 0.7152, 0.0722)) * solarIrradiance;
  let alpha = clamp((1.0 - exp(-optical * intensity * 22.0)) * 0.78, 0.0, 0.78);
  return vec4<f32>(color, alpha);
}
`;
