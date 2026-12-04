import * as THREE from "three";
import {OrbitControls} from "./vendor/OrbitControls.js";

import {RGBELoader} from "./vendor/RGBELoader.js";

const v3 = a => new THREE.Vector3().fromArray(a);
const quat = a => new THREE.Quaternion().fromArray(a);
const number = (n) => Number(n).toFixed(3);

// Three r171 stores radial point-light depth in a 4 × 2 cube-face atlas.
// Estimate blocker distance first so feet keep contact shadows while a raised
// chair back casts a penumbra proportional to the actual emitter radius.
const pointShadow = `
float getPointShadow(sampler2D atlas, vec2 mapSize, float intensity, float bias, float emitterRadius,
                     vec4 coord, float nearPlane, float farPlane) {
  float distanceToLight = length(coord.xyz);
  if (distanceToLight < nearPlane || distanceToLight > farPlane) return 1.0;
  vec3 ray = coord.xyz / distanceToLight;
  vec3 tangent = normalize(cross(ray, abs(ray.z) < 0.9 ? vec3(0,0,1) : vec3(0,1,0)));
  vec3 bitangent = cross(ray, tangent);
  float atlasTexel = 0.5 / mapSize.y;
  float receiver = (distanceToLight - nearPlane) / (farPlane - nearPlane) + bias;
  vec3 plane = cross(dFdx(coord.xyz), dFdy(coord.xyz));
  float normalProjection = dot(plane, ray);
  // Compare each tap against the same receiving surface, including sloping floors.
  // Clamp grazing angles, where a local tangent plane is an unstable approximation.
  vec2 slope = vec2(dot(plane, tangent), dot(plane, bitangent));
  slope = abs(normalProjection) > 1e-10 ? clamp(slope / normalProjection, -2.0, 2.0) : vec2(0);
  float search = emitterRadius / distanceToLight;
  float rotation = 6.2831853 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  float depthSum = 0.0;
  float blockers = 0.0;
  for (int i = 0; i < 20; ++i) {
    float angle = rotation + float(i) * 2.39996323;
    vec2 disk = vec2(cos(angle), sin(angle)) * search * sqrt(float(i) / 20.0);
    vec2 uv = cubeToUV(normalize(ray + tangent * disk.x + bitangent * disk.y), atlasTexel);
    float tapDepth = receiver - dot(slope, disk) * distanceToLight / (farPlane - nearPlane);
    float depth = unpackRGBAToDepth(texture2D(atlas, uv));
    if (depth < tapDepth) {
      depthSum += mix(nearPlane, farPlane, depth);
      blockers += 1.0;
    }
  }
  float blocker = blockers > 0.0 ? depthSum / blockers : distanceToLight;
  float width = clamp(search * (distanceToLight - blocker) / max(blocker, nearPlane),
                      2.0 / mapSize.y, max(search * 2.0, 2.0 / mapSize.y));
  float lit = 0.0;
  for (int i = 0; i < 48; ++i) {
    float angle = rotation + (float(i) + 0.5) * 2.39996323;
    vec2 disk = vec2(cos(angle), sin(angle)) * width * sqrt((float(i) + 0.5) / 48.0);
    vec2 uv = cubeToUV(normalize(ray + tangent * disk.x + bitangent * disk.y), atlasTexel);
    float tapDepth = receiver - dot(slope, disk) * distanceToLight / (farPlane - nearPlane);
    lit += texture2DCompare(atlas, uv, tapDepth);
  }
  return mix(1.0, lit / 48.0, intensity);
}
`;

// Keep Three's directional and spot shadow implementation. Only the point
// lights use our finite-radius filter in place of its fixed nine atlas taps.
const shadowChunk = THREE.ShaderChunk.shadowmap_pars_fragment;
const pointStart = shadowChunk.indexOf("float getPointShadow(");
if (pointStart < 0) throw new Error("Unsupported Three.js point shadow shader");
THREE.ShaderChunk.shadowmap_pars_fragment =
  shadowChunk.slice(0, pointStart) + pointShadow + shadowChunk.slice(shadowChunk.lastIndexOf("#endif"));

// Retry complete reads, including failures reported after the HTTP headers arrived.
async function retryAsset(read) {
  for (let attempt=0; ; attempt++) {
    try { return await read(attempt); }
    catch(error) {
      if(attempt===2) throw error;
      await new Promise(resolve=>setTimeout(resolve,350 * (attempt+1)));
    }
  }
}

export async function json(url) {
  const immutable = /\/[^/]+\/[0-9a-f]{24}\/scene\.json$/.test(new URL(url, document.baseURI).pathname);
  const read=async attempt=>{
    const response=await fetch(url,{cache:immutable?(attempt?"reload":"force-cache"):"no-store"});
    if(!response.ok) throw new Error(`读取失败 (${response.status})`);
    return response.json();
  };
  return immutable ? retryAsset(read) : read(0);
}

async function binary(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`几何读取失败 (${response.status})`);
  if (url.pathname.endsWith(".gz")) {
    const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
    return new Float32Array(await new Response(stream).arrayBuffer());
  }
  return new Float32Array(await response.arrayBuffer());
}

async function geometryResponse(url, headers, cache) {
  const controller=new AbortController();
  let timer;
  const watch=()=>{clearTimeout(timer); timer=setTimeout(()=>controller.abort(),15000);};
  watch();
  try {
    const response=await fetch(url,{headers,cache,priority:"high",signal:controller.signal});
    if(!response.ok) throw new Error(`几何读取失败 (${response.status})`);
    const reader=response.body.getReader(), blocks=[];
    for (;;) {
      watch();
      const {done,value}=await reader.read();
      if(done) break;
      blocks.push(value);
    }
    return {response, blob:new Blob(blocks)};
  } finally {clearTimeout(timer);}
}

async function compressedGeometry(url, attempt) {
  if(!attempt) return (await geometryResponse(url,{},"force-cache")).blob;
  // A stalled CDN stream can resume in smaller, independently retryable byte ranges.
  // Static servers without Range support return the complete gzip resource with 200.
  const pieces=[];
  let offset=0, total;
  do {
    const end=offset+512*1024-1;
    const {response,blob}=await retryAsset(()=>geometryResponse(url,{Range:`bytes=${offset}-${end}`},"reload"));
    if(response.status===200) return blob;
    const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range")||"");
    if(!range || +range[1]!==offset || +range[2]+1!==offset+blob.size || !blob.size ||
        (total!==undefined && +range[3]!==total)) throw new Error("几何分段不完整");
    total=+range[3];
    pieces.push(blob);
    offset+=blob.size;
  } while(offset<total);
  return new Blob(pieces);
}

async function geometryBuffer(geometry, full) {
  if (geometry.encoding !== "float32-byte-planes-gzip") throw new Error("未知几何编码");
  const size = geometry.parts.reduce((sum, chunk) => sum + chunk.bytes, 0);
  const buffer = new Uint8Array(size);
  let next = 0, offset = 0;
  async function worker() {
    while (next < geometry.parts.length) {
      const chunk = geometry.parts[next++], start = offset;
      offset += chunk.bytes;
      const url = new URL("../../../../geometry/" + chunk.sha256 + ".gz", full);
      const planes=await retryAsset(async attempt=>{
        const blob=await compressedGeometry(url,attempt);
        const stream=blob.stream().pipeThrough(new DecompressionStream("gzip"));
        const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
        if(bytes.length!==chunk.bytes) throw new Error("几何数据长度不匹配");
        return bytes;
      });
      const count = planes.length / 4;
      for (let lane = 0; lane < 4; lane++) {
        for (let i = 0; i < count; i++) buffer[start + 4 * i + lane] = planes[lane * count + i];
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(4, geometry.parts.length)}, worker));
  return new Float32Array(buffer.buffer);
}

function part(values, span) {
  return values.subarray(span.start, span.start + span.count);
}

function shape(row, definitions, buffer) {
  const [x,y,z] = row.size;
  let geometry;
  switch (row.type) {
    case "box": return new THREE.BoxGeometry(2*x,2*y,2*z);
    case "plane": return new THREE.PlaneGeometry(2*x,2*y);
    case "cylinder": return new THREE.CylinderGeometry(x,x,2*y,24).rotateX(Math.PI/2);
    case "capsule": return new THREE.CapsuleGeometry(x,2*y,7,18).rotateX(Math.PI/2);
    case "sphere": return new THREE.SphereGeometry(x,20,14);
    case "ellipsoid": return new THREE.SphereGeometry(1,20,14).scale(x,y,z);
    case "mesh": {
      const mesh = definitions[row.mesh];
      geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(part(buffer,mesh.position),3));
      if (mesh.index) geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(part(buffer,mesh.index)),1));
      if (mesh.uv) geometry.setAttribute("uv",new THREE.BufferAttribute(part(buffer,mesh.uv),2));
      if (mesh.normal) geometry.setAttribute("normal",new THREE.BufferAttribute(part(buffer,mesh.normal),3));
      else geometry.computeVertexNormals();
      return geometry;
    }
    default: throw new Error(`未支持的几何 ${row.type}`);
  }
}

function rgb(rgba) {
  return new THREE.Color().setRGB(rgba[0],rgba[1],rgba[2],THREE.LinearSRGBColorSpace);
}

export class Viewer {
  constructor(node, events) {
    this.node=node; this.events=events;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#d7e2d9");
    this.camera = new THREE.PerspectiveCamera(46,1,.025,120);
    this.camera.up.set(0,0,1);
    this.compass=node.querySelector("#orientation").getContext("2d");
    this.renderer = new THREE.WebGLRenderer({antialias:true, preserveDrawingBuffer:true, alpha:false});
    this.renderer.setPixelRatio(Math.min(1.65,devicePixelRatio));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.canvas = this.renderer.domElement;
    this.canvas.tabIndex=0;
    this.canvas.setAttribute("aria-label","可交互的三维场景");
    node.prepend(this.canvas);
    this.controls=new OrbitControls(this.camera,this.canvas);
    this.controls.enableDamping=true;
    this.controls.dampingFactor=.16;
    this.controls.minDistance=.08;
    this.controls.maxDistance=70;
    this.controls.maxPolarAngle=Math.PI*.49;
    this.controls.addEventListener("change",()=>this.changed());
    this.renderer.shadowMap.enabled=true;
    this.renderer.shadowMap.type=THREE.PCFSoftShadowMap;
    this.helpers=new THREE.Group();
    this.scene.add(this.helpers);
    this.highlight = new THREE.Box3Helper(new THREE.Box3(),0x22af93);
    this.highlight.visible=false;
    this.helpers.add(this.highlight);
    this.edge = new THREE.Line(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({color:0xffb400,depthTest:false}));
    this.edge.renderOrder=8;
    this.edge.visible=false;
    this.helpers.add(this.edge);
    this.bounds=null;
    this.mode="original";
    this.showBounds=false;
    this.hideWalls=false; this.hideRobot=false; this.hideBedding=false; this.cutaway=true;
    this.navigation="orbit";
    this.measuring=false; this.points=[]; this.keys=new Set(); this.jointValues=new Map();
    this.dirty=true;
    this.last=performance.now();
    this.bindInput();
    this.resizeObserver=new ResizeObserver(()=>this.resize());
    this.resizeObserver.observe(node);
    requestAnimationFrame(now=>this.tick(now));
  }

  resize() {
    const size=this.node.getBoundingClientRect();
    if (!size.width || !size.height) return;
    this.renderer.setSize(size.width,size.height,false);
    this.camera.aspect=size.width/size.height;
    const horizontalFov=this.data?.horizontal_fov_deg??(this.data?.runtime?90:null);
    this.camera.fov=horizontalFov
      ? THREE.MathUtils.radToDeg(2*Math.atan(Math.tan(THREE.MathUtils.degToRad(horizontalFov)/2)/this.camera.aspect))
      : 46;
    this.camera.updateProjectionMatrix();
    this.dirty=true;
  }

  changed() {
    this.dirty=true;
    this.events.view?.(this.view());
  }

  drawAxes() {
    const ctx=this.compass;
    const inverse=this.camera.quaternion.clone().invert();
    const x=36,y=32;
    ctx.clearRect(0,0,72,64);
    ctx.font="600 10px ui-monospace,monospace";
    ctx.textAlign="center";
    ctx.textBaseline="middle";
    ctx.lineWidth=1.5;
    for(const [axis,label,color] of [
      [[1,0,0],"+X","#2f6958"],[[0,1,0],"+Y","#325b70"],[[0,0,1],"+Z","#735842"],
    ]) {
      const p=v3(axis).applyQuaternion(inverse);
      if(Math.hypot(p.x,p.y)<.20)continue;
      ctx.strokeStyle=color;ctx.fillStyle=color;
      ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x+18*p.x,y-18*p.y);ctx.stroke();
      ctx.fillText(label,x+25*p.x,y-25*p.y);
    }
  }

  async open(manifest,url,isCurrent=()=>true) {
    const full=new URL(url,document.baseURI);
    const dome=(manifest.lights||[]).find(source=>source.kind==="dome");
    const textures=new Map();
    const images=new Map(), queue=[];
    const loader=new THREE.ImageLoader();
    let active=0, limit=2;
    const pump=()=>{
      while(active<limit && queue.length && isCurrent()) {
        const {path,resolve,reject}=queue.shift();
        active++;
        retryAsset(attempt=>{
          const url=new URL(path,full);
          if(attempt) url.searchParams.set("retry",String(attempt));
          return loader.loadAsync(url.href);
        }).then(resolve,reject).finally(()=>{active--;pump();});
      }
    };
    const imageFor=path=>{
      if(!images.has(path)) {
        images.set(path,new Promise((resolve,reject)=>queue.push({path,resolve,reject})));
        pump();
      }
      return images.get(path);
    };
    const loadTexture=(material,role)=>{
      const path=material[role];
      if(!path)return null;
      const color=role==="texture"||role==="emissive";
      const key=`${path}/${material.repeat}/${color}`;
      if(!textures.has(key)) {
        const texture=new THREE.Texture();
        imageFor(path).then(image=>{
          if(!isCurrent()) return;
          texture.image=image;
          texture.needsUpdate=true;
          this.dirty=true;
        }).catch(()=>{if(isCurrent()) this.events.assetError?.(path);});
        texture.colorSpace=color?THREE.SRGBColorSpace:THREE.NoColorSpace;
        texture.wrapS=texture.wrapT=THREE.RepeatWrapping;
        texture.repeat.fromArray(material.repeat||[1,1]);
        texture.anisotropy=Math.min(4,this.renderer.capabilities.getMaxAnisotropy());
        textures.set(key,texture);
      }
      return textures.get(key);
    };
    const textureMap=(material,geometry,role="texture")=>
      geometry.hasAttribute("uv") ? loadTexture(material,role) : null;
    const resources=Promise.all([
      geometryBuffer(manifest.geometry, full),
      dome?retryAsset(()=>new RGBELoader().loadAsync(new URL(dome.texture,full).href)):null,
      manifest.water?retryAsset(()=>binary(new URL(manifest.water.file,full))):null
    ]);
    // Start image requests during mesh transfer. Reuse the same sampler when building materials.
    const used = new Set(manifest.geoms.filter(row=>row.visual && manifest.meshes[row.mesh]?.uv).map(row=>row.material));
    for(const row of manifest.flexes) if(row.uv) used.add(row.material);
    for(const id of used) {
      const material=manifest.materials[id];
      if(material) for(const role of ["texture","normal","roughness_map","metallic_map","occlusion","emissive","orm"])
        loadTexture(material,role);
    }
    let buffer,environment,water;
    try {
      [buffer,environment,water]=await resources;
    } catch(error) {
      for(const texture of textures.values()) texture.dispose();
      throw error;
    }
    if(!isCurrent()){
      environment?.dispose();
      for(const texture of textures.values()) texture.dispose();
      return;
    }
    limit=5;
    pump();
    this.unload();
    this.textures=textures;
    this.data=manifest;
    this.rows=new Map();
    this.nodes=new Map();
    this.bounds=manifest.bounds_m;
    this.replayHiddenBodies=new Set();
    this.group=new THREE.Group();
    this.fixtureEmitters=[];
    this.domeSource=dome;
    this.scene.add(this.group);
    const interior=manifest.lights?.some(source=>source.baked_indirect);
    this.renderer.toneMappingExposure=manifest.lights?2**(manifest.exposure_ev+(interior?1.05:.30)):1.15;
    if(!manifest.lights) {
      this.group.add(new THREE.HemisphereLight(0xf7fbff,0xa9b5a5,2.7));
      const inspectionLight=new THREE.DirectionalLight(0xfff7e6,2.25);
      inspectionLight.position.set(-2.6,-3.4,9.5);
      this.group.add(inspectionLight);
    }
    for(const source of manifest.lights||[]) {
      if(source.kind==="dome") {
        this.environment=environment;
        this.environment.mapping=THREE.EquirectangularReflectionMapping;
        this.scene.environment=this.environment;
        this.scene.environmentRotation.x=Math.PI/2;
        this.scene.environmentIntensity=source.intensity;
        continue;
      }
      const color=rgb(source.color);
      const lamp=source.kind==="point"
        ? new THREE.PointLight(color,source.candela,source.range_m)
        : new THREE.SpotLight(color,source.candela,source.range_m,THREE.MathUtils.degToRad(89));
      lamp.position.fromArray(source.position);
      if(lamp.target) {
        lamp.target.position.copy(lamp.position).add(v3(source.direction));
        this.group.add(lamp.target);
      }
      lamp.castShadow=source.shadows;
      const atlasColumns = lamp.isPointLight ? 4 : 1;
      const resolution = Math.min(source.fixture_preset ? 1024 : 512,
        this.renderer.capabilities.maxTextureSize / atlasColumns);
      lamp.shadow.mapSize.set(resolution,resolution);
      if (lamp.isPointLight) lamp.shadow.radius = source.radius_m;
      // Keep the rectangular ceiling fixtures’ shadow texels within the room.
      if (lamp.isSpotLight) lamp.shadow.focus = THREE.MathUtils.degToRad(80) / lamp.angle;
      lamp.shadow.camera.near=Math.max(.025,source.radius_m*.35);
      lamp.shadow.camera.far=source.range_m;
      lamp.shadow.bias=-.0004;
      lamp.shadow.normalBias=.004;
      this.group.add(lamp);
      this.fixtureEmitters.push({lamp,source});
    }
    if(water)this.water(water,manifest.water.spacing_m);
    this.jointValues.clear();
    this.bodyNodes=manifest.bodies.map(row=>{
      const group=new THREE.Group();
      group.position.fromArray(row.position);
      group.quaternion.fromArray(row.quaternion);
      group.userData.row=row;
      this.rows.set(row.key,row);
      this.nodes.set(row.key,group);
      for(const joint of row.joints) this.jointValues.set(joint.key,joint.q_reset);
      return group;
    });
    for(const row of manifest.bodies) {
      const parent=row.parent===null?this.group:this.bodyNodes[row.parent];
      parent.add(this.bodyNodes[row.index]);
    }
    this.geometries=new Map();
    this.meshes=manifest.geoms.map(row=>{
      const cached=row.mesh===null?null:this.geometries.get(row.mesh);
      const geometry=cached||shape(row,manifest.meshes,buffer);
      if(row.mesh!==null && !cached) this.geometries.set(row.mesh,geometry);
      const material=manifest.materials[row.material]||{};
      const color=rgb(row.rgba);
      const roughness=Number.isFinite(material.roughness)?material.roughness:.8;
      const orm=textureMap(material,geometry,"orm");
      const roughnessMap=textureMap(material,geometry,"roughness_map")||orm;
      const metalnessMap=textureMap(material,geometry,"metallic_map")||orm;
      const emissiveMap=textureMap(material,geometry,"emissive");
      const hasSpecular = material.specular !== undefined;
      const Surface = hasSpecular ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial;
      const rootF0 = hasSpecular ? Math.sqrt(.08 * material.specular) : 0;
      const own=new Surface({
        ...(hasSpecular ? {ior:(1 + rootF0) / (1 - rootF0)} : {}),
        color, roughness:roughnessMap?1:roughness, metalness:metalnessMap?1:material.metalness||0,
        opacity:row.rgba[3], transparent:row.rgba[3]<.995, depthWrite:row.rgba[3]>=.995, side:THREE.DoubleSide,
        map:textureMap(material,geometry), normalMap:textureMap(material,geometry,"normal"),
        roughnessMap, metalnessMap, aoMap:textureMap(material,geometry,"occlusion")||orm,
        emissiveMap, emissive:emissiveMap?0xffffff:color, emissiveIntensity:emissiveMap?1:material.emission||0
      });
      const white=new THREE.MeshStandardMaterial({color:row.robot?0xc7ced2:row.wall?0xe2e7e2:0xe9ede7,
        roughness:.91,side:THREE.DoubleSide});
      const collision=new THREE.MeshStandardMaterial({color:row.robot?0x65b4db:0x28b6bd,
        opacity:row.name==="floor"?.10:row.wall?.15:.38, transparent:true,depthWrite:false,
        side:THREE.DoubleSide,polygonOffset:true,polygonOffsetFactor:-1.5,polygonOffsetUnits:-2});
      // Surveyed floors and perimeter walls are closed solids. Their far faces
      // cast shadows while the lit inner surfaces can receive furniture shadows.
      if (/^(?:Open_[SL]-ARC-01|Open_L-ARC-04)[.]/.test(row.actor || "") && row.visual) {
        own.shadowSide = white.shadowSide = THREE.BackSide;
      }
      const mesh=new THREE.Mesh(geometry,own);
      mesh.castShadow=row.visual && row.rgba[3]>=.995;
      mesh.receiveShadow=true;
      mesh.position.fromArray(row.position);
      mesh.quaternion.fromArray(row.quaternion);
      mesh.userData={row,own,white,collision, isMesh:true};
      this.bodyNodes[row.body].add(mesh);
      this.rows.set(row.key,row);
      this.nodes.set(row.key,mesh);
      let overlay=null;
      if(row.collision) {
        const collisionGeometry=row.collision_mesh
          ? shape({...row,type:"mesh",mesh:row.collision_mesh},{[row.collision_mesh]:row.collision_geometry},buffer)
          : geometry;
        overlay=new THREE.Mesh(collisionGeometry,collision);
        overlay.position.copy(mesh.position);
        overlay.quaternion.copy(mesh.quaternion);
        overlay.userData.row=row;
        overlay.renderOrder=2;
        this.bodyNodes[row.body].add(overlay);
      }
      return {row,mesh,overlay};
    });
    this.flexes=manifest.flexes.map(row=>{
      const geom=new THREE.BufferGeometry();
      geom.setAttribute("position",new THREE.BufferAttribute(part(buffer,row.position).slice(),3));
      geom.setIndex(new THREE.BufferAttribute(Uint32Array.from(row.triangles.flat()),1));
      if(row.uv)geom.setAttribute("uv",new THREE.BufferAttribute(part(buffer,row.uv),2));
      geom.computeVertexNormals();
      const own=new THREE.MeshStandardMaterial({color:rgb(row.rgba),roughness:.97,side:THREE.DoubleSide,
        map:textureMap(manifest.materials[row.material]||{},geom)});
      const white=new THREE.MeshStandardMaterial({color:0xc0cdc5,roughness:.95,side:THREE.DoubleSide});
      const collision=new THREE.MeshStandardMaterial({color:0x28b6bd,side:THREE.DoubleSide,
        opacity:.43,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2});
      const mesh=new THREE.Mesh(geom,own);
      mesh.castShadow=row.rgba[3]>=.995;
      mesh.receiveShadow=true;
      mesh.userData.row=row;
      this.group.add(mesh);
      this.rows.set(row.key,row);
      this.nodes.set(row.key,mesh);
      return {row,mesh,own,white,collision,initial:geom.getAttribute("position").array.slice()};
    });
    for(const site of manifest.sites) this.rows.set(site.key,site);
    for(const body of manifest.bodies) for(const joint of body.joints) {
      if(joint.range&&Number.isFinite(joint.q_authored)&&joint.q_reset!==joint.q_authored) this.updateJoint(joint,joint.q_authored,true);
    }
    this.select(null);
    this.clearMeasurement();
    this.appearance(this.mode,this.hideWalls,this.hideRobot);
    this.resize();
  }

  lighting(preset) {
    for(const {lamp,source} of this.fixtureEmitters||[])
      lamp.visible=preset==="ideal"||source.fixture_preset;
    if(this.domeSource)this.scene.environmentIntensity=preset==="ideal"||this.domeSource.fixture_preset?this.domeSource.intensity:0;
    this.dirty=true;
  }

  unload() {
    if(!this.group) return;
    const unique=new Set();
    this.group.traverse(object=>{
      if(object.geometry) unique.add(object.geometry);
      if(object.material) unique.add(object.material);
      for(const key of ["own","white","collision"]) if(object.userData[key]) unique.add(object.userData[key]);
    });
    if(this.textures) for(const texture of this.textures.values()) unique.add(texture);
    for(const entry of this.flexes||[]) {
      unique.add(entry.own); unique.add(entry.white); unique.add(entry.collision);
    }
    for(const item of unique) item.dispose();
    for(const lamp of this.group.children) lamp.shadow?.dispose();
    this.scene.environment=null;
    this.environment?.dispose();
    this.environment=null;
    this.group.removeFromParent();
    this.edge.visible=false;
  }

  appearance(mode,walls,robot,bedding=this.hideBedding) {
    this.mode=mode; this.hideWalls=walls; this.hideRobot=robot; this.hideBedding=bedding;
    const physical=mode==="physical"||mode==="contacts";
    for(const {row,mesh,overlay} of this.meshes||[]) {
      const shown=!this.replayHiddenBodies.has(row.body)&&!(row.wall&&walls)&&!(row.cutaway&&this.cutaway)&&!(row.robot&&robot)&&!(row.bedding&&bedding);
      const visual=mode!=="collision-only"&&(physical&&this.data.runtime?row.native_visual:row.visual);
      const debuggerOn=["collision","collision-only","contacts"].includes(mode);
      const exactCollision=row.collision&&!row.collision_proxy&&!(row.substitution&&row.type==="box")&&(row.type!=="mesh"||row.collision_mesh);
      mesh.visible=shown&&visual;
      mesh.material=mode==="white"?mesh.userData.white:mesh.userData.own;
      if(overlay) overlay.visible=shown&&debuggerOn&&Boolean(exactCollision);
    }
    for(const {row,mesh,own,white,collision} of this.flexes||[]) {
      const overlay=["collision","collision-only","contacts"].includes(mode)&&(row.collision||row.name==="blanket");
      const bedSpace=this.data.runtime&&!this.data.ue_registered&&this.data.variant.scene==="bedroom";
      mesh.visible=(mode==="collision-only"?overlay:(row.rgba[3]>0||overlay))&&!(row.bedding&&bedding)&&(!bedSpace||physical||overlay);
      mesh.material=overlay?collision:mode==="white"?white:own;
      if (mesh.material===collision) collision.wireframe=mode==="contacts";
      mesh.renderOrder=overlay?2:0;
    }
    if(this.contactMarkers)this.contactMarkers.visible=mode==="contacts";
    this.refreshBox();
    this.dirty=true;
  }

  resetPose() {
    this.edge.visible=false;
    this.showContacts([]);
    for(const row of this.data.bodies) {
      const object=this.bodyNodes[row.index];
      object.position.fromArray(row.position);
      object.quaternion.fromArray(row.quaternion);
      for(const joint of row.joints) this.jointValues.set(joint.key,joint.q_reset);
    }
    for(const {mesh,initial} of this.flexes) {
      const vertex=mesh.geometry.attributes.position;
      vertex.array.set(initial);vertex.needsUpdate=true;
      mesh.geometry.computeVertexNormals();mesh.geometry.computeBoundingSphere();
    }
    this.refreshBox();
  }

  replayPose(values,index,meta) {
    if(meta.version!==this.data.version) throw new Error("录制版本与三维模型不同");
    if(this.replayBodyMask!==meta) {
      this.replayHiddenBodies=new Set(meta.hidden_bodies||[]);
      this.replayBodyMask=meta;
      this.appearance(this.mode,this.hideWalls,this.hideRobot,this.hideBedding);
    }
    let start=index*meta.stride_floats;
    for(const node of this.bodyNodes) {
      node.position.fromArray(values,start);node.quaternion.fromArray(values,start+3).normalize();
      start+=7;
    }
    for(const row of this.data.bodies) {
      const joint=row.joints.find(j=>j.preview);
      if(!joint)continue;
      const node=this.bodyNodes[row.index];
      const base=quat(row.quaternion);
      const axis=v3(joint.axis_local);
      let change;
      if(joint.type==="slide") {
        change=node.position.clone().sub(v3(row.position)).dot(axis.applyQuaternion(base));
      }else{
        const delta=base.invert().multiply(node.quaternion);
        change=2*Math.atan2(axis.dot(new THREE.Vector3(delta.x,delta.y,delta.z)),delta.w);
        if(change>Math.PI)change-=2*Math.PI;
        if(change< -Math.PI)change+=2*Math.PI;
      }
      const position=joint.q_reset+change;
      this.jointValues.set(joint.key,position);
      this.events.joint?.(joint,position);
    }
    for(const {mesh,row} of this.flexes) {
      if(!meta.flex_vertex_count)continue;
      const p=mesh.geometry.attributes.position;
      const a=start+row.vertex_start*3;
      p.array.set(values.subarray(a,a+row.vertex_count*3));
      p.needsUpdate=true;
      mesh.geometry.computeVertexNormals();
      mesh.geometry.computeBoundingSphere();
    }
    if(meta.particle_count) {
      const a=start+meta.flex_vertex_count*3;
      this.water(values.subarray(a,a+meta.particle_count*3),meta.particle_spacing_m);
    }
    this.refreshBox();
  }

  setWaterMode(mode) {
    this.waterMode=mode;
    if(this.waterDots) this.waterDots.visible=mode==="particles";
    if(this.waterSurface) this.waterSurface.visible=mode!=="particles";
    this.dirty=true;
  }

  water(particles, spacing) {
    if(!this.waterDots || this.waterDots.parent!==this.group) {
      this.waterDots=new THREE.Points(new THREE.BufferGeometry(),
        new THREE.PointsMaterial({color:0x3ce5fa,size:.009,opacity:.72,transparent:true,depthWrite:false}));
      this.waterSurface=new THREE.Mesh(new THREE.BufferGeometry(),new THREE.MeshStandardMaterial({
        color:0x1dbae4,roughness:.17,metalness:.14,transparent:true,opacity:.78,side:THREE.DoubleSide}));
      this.group.add(this.waterDots,this.waterSurface);
    }
    this.waterDots.geometry.setAttribute("position",new THREE.BufferAttribute(particles.slice(),3));
    this.waterDots.geometry.computeBoundingSphere();
    // Height-field preview of the measured particle surface. Isolated cells stay separated.
    const cell=2*spacing, levels=new Map(), key=(x,y)=>`${x}/${y}`;
    for(let i=0;i<particles.length;i+=3) {
      const x=Math.floor(particles[i]/cell), y=Math.floor(particles[i+1]/cell);
      const id=key(x,y), z=particles[i+2];
      if(z>(levels.get(id)?.z??-Infinity)) levels.set(id,{x,y,z});
    }
    const faces=[];
    const triangle=(a,b,c)=>{
      if(!b||!c||Math.max(a.z,b.z,c.z)-Math.min(a.z,b.z,c.z)>2.5*cell)return;
      for(const v of [a,b,c]) faces.push((v.x+.5)*cell,(v.y+.5)*cell,v.z+spacing*.3);
    };
    for(const a of levels.values()) {
      const b=levels.get(key(a.x+1,a.y)), c=levels.get(key(a.x,a.y+1)), d=levels.get(key(a.x+1,a.y+1));
      triangle(a,b,c);
      if(d) triangle(d,c,b);
    }
    this.waterSurface.geometry.setAttribute("position",new THREE.Float32BufferAttribute(faces,3));
    this.waterSurface.geometry.computeVertexNormals();
    this.waterSurface.geometry.computeBoundingSphere();
    this.setWaterMode(this.waterMode||"surface");
    if(!faces.length) this.waterDots.visible=true;
  }

  showContacts(contacts) {
    if(!this.group)return;
    if(!this.contactMarkers || this.contactMarkers.parent!==this.group) {
      this.contactMarkers=new THREE.LineSegments(new THREE.BufferGeometry(),
        new THREE.LineBasicMaterial({color:0xff613b,depthTest:false}));
      this.group.add(this.contactMarkers);
    }
    const points=[];
    for(const c of contacts||[]) {
      if(!c.point||!c.normal)continue;
      points.push(...c.point,...c.point.map((n,i)=>n+c.normal[i]*.055));
    }
    this.contactMarkers.geometry.setAttribute("position",new THREE.Float32BufferAttribute(points,3));
    this.contactMarkers.geometry.computeBoundingSphere();
    this.contactMarkers.visible=this.mode==="contacts";
    this.dirty=true;
  }

  focus(key,{distance}={}) {
    const node=this.nodes.get(key);
    if(!node)return;
    node.updateWorldMatrix(true,true);
    const bounds=new THREE.Box3();
    node.traverseVisible(child=>{
      if(!child.geometry)return;
      child.geometry.computeBoundingBox();
      bounds.union(child.geometry.boundingBox.clone().applyMatrix4(child.matrixWorld));
    });
    if(bounds.isEmpty())return;
    const center=bounds.getCenter(new THREE.Vector3());
    const span=bounds.getSize(new THREE.Vector3()).length();
    const direction=this.camera.position.clone().sub(this.controls.target).normalize();
    if(Math.abs(direction.z)>.85)direction.set(.5,-.7,.38).normalize();
    const eye=center.clone().addScaledVector(direction,distance||Math.max(.35,span*1.5));
    this.preset({id:"focus",eye:eye.toArray(),target:center.toArray()});
  }

  showEdge(pair) {
    const flex=this.flexes.find(item=>item.row.name==="blanket");
    this.edge.visible=Boolean(pair&&flex&&pair.every(i=>i>=0&&i<flex.row.vertex_count));
    if(this.edge.visible) {
      const p=flex.mesh.geometry.attributes.position.array;
      const values=Float32Array.from(pair.flatMap(i=>Array.from(p.subarray(3*i,3*i+3))));
      this.edge.geometry.dispose();
      this.edge.geometry=new THREE.BufferGeometry().setAttribute("position",new THREE.BufferAttribute(values,3));
    }
    this.dirty=true;
  }

  focusEdge() {
    if(!this.edge.visible)return;
    const points=this.edge.geometry.attributes.position;
    const target=new THREE.Vector3().fromBufferAttribute(points,0)
      .lerp(new THREE.Vector3().fromBufferAttribute(points,1),.5);
    const eye=this.camera.position.clone().sub(this.controls.target).normalize().multiplyScalar(.62).add(target);
    this.applyView({eye:eye.toArray(),target:target.toArray(),navigation:"orbit"});
  }

  jointFor(key) {
    let row=this.rows.get(key);
    if(!row) return null;
    if(row.body!==undefined) row=this.data.bodies[row.body];
    while(row) {
      const target=row.joints?.find(j=>j.preview);
      if(target) return target;
      row=row.parent===null?null:this.data.bodies[row.parent];
    }
    return null;
  }

  updateJoint(joint,amount,authored=false) {
    const row=this.data.bodies[joint.body];
    const node=this.bodyNodes[row.index];
    const value=authored?Number(amount):THREE.MathUtils.clamp(Number(amount),...joint.range);
    if(!Number.isFinite(value)) return;
    const initial=quat(row.quaternion);
    const shift=value-joint.q_reset;
    const axis=v3(joint.axis_local).normalize();
    const pivot=v3(joint.anchor_local_m);
    node.position.fromArray(row.position);
    node.quaternion.copy(initial);
    if(joint.type==="slide") node.position.add(axis.multiplyScalar(shift).applyQuaternion(initial));
    else {
      const rotation=new THREE.Quaternion().setFromAxisAngle(axis,shift);
      const delta=pivot.clone().sub(pivot.clone().applyQuaternion(rotation));
      node.position.add(delta.applyQuaternion(initial));
      node.quaternion.multiply(rotation);
    }
    this.jointValues.set(joint.key,value);
    this.refreshBox();
    this.events.joint?.(joint,value);
  }

  select(key) {
    this.selected=key;
    this.refreshBox();
  }

  refreshBox() {
    const item=this.nodes?.get(this.selected);
    this.highlight.visible=Boolean(this.showBounds&&item&&item.visible);
    if(this.highlight.visible) {
      item.updateWorldMatrix(true,true);
      this.highlight.box.setFromObject(item);
      this.highlight.visible=!this.highlight.box.isEmpty();
    }
    this.dirty=true;
  }

  worldPosition(item) {
    const object=this.nodes.get(item.key);
    if(item.key.startsWith("flex:")&&object){
      object.geometry.computeBoundingBox();
      return object.geometry.boundingBox.getCenter(new THREE.Vector3()).toArray();
    }
    return object?object.getWorldPosition(new THREE.Vector3()).toArray():item.world_m;
  }

  preset(row) {
    this.cutaway=true;
    this.appearance(this.mode,this.hideWalls,this.hideRobot);
    this.applyView({eye:row.eye,target:row.target,up:row.up,navigation:"orbit"});
  }

  view() {
    return {eye:this.camera.position.toArray(),target:this.controls.target.toArray(),up:this.camera.up.toArray(),navigation:this.navigation};
  }

  applyView(state) {
    if(!state||!Array.isArray(state.eye)||!Array.isArray(state.target) ||
      ![...state.eye,...state.target].every(Number.isFinite)) return;
    const up=Array.isArray(state.up)&&state.up.length===3&&state.up.every(Number.isFinite)?state.up:[0,0,1];
    this.camera.up.fromArray(up).normalize();
    this.controls._quat.setFromUnitVectors(this.camera.up,new THREE.Vector3(0,1,0));
    this.controls._quatInverse.copy(this.controls._quat).invert();
    this.camera.position.fromArray(state.eye);
    this.controls.target.fromArray(state.target);
    this.navigation=state.navigation==="walk"?"walk":"orbit";
    this.controls.enabled=this.navigation==="orbit";
    this.camera.lookAt(this.controls.target);
    if(this.controls.enabled)this.controls.update();
    this.events.navigation?.(this.navigation);
    this.changed();
  }

  setNavigation(mode) {
    if(mode==="walk"&&this.navigation!=="walk") {
      const eye=this.camera.position.clone();
      if(eye.z>2.5||eye.z<.75) {
        const preset=this.data.presets.find(p=>p.id==="entry")||this.data.presets[0];
        this.camera.position.fromArray(preset.eye);
        this.controls.target.fromArray(preset.target);
      }
    }
    this.applyView({...this.view(),navigation:mode});
    this.canvas.focus({preventScroll:true});
  }

  walk(direction,distance) {
    const forward=this.controls.target.clone().sub(this.camera.position);
    forward.z=0;
    if(forward.lengthSq()<1e-8)forward.set(0,1,0);
    forward.normalize();
    const right=new THREE.Vector3().crossVectors(forward,new THREE.Vector3(0,0,1));
    const step=direction==="forward"?forward:direction==="back"?forward.negate():direction==="right"?right:right.negate();
    step.multiplyScalar(distance);
    if(this.bounds) {
      const intended=this.camera.position.clone().add(step);
      for(let i=0;i<2;i++) step.setComponent(i,THREE.MathUtils.clamp(intended.getComponent(i),
        this.bounds[0][i]+.05,this.bounds[1][i]-.05)-this.camera.position.getComponent(i));
    }
    this.camera.position.add(step);
    this.controls.target.add(step);
    this.camera.lookAt(this.controls.target);
    this.changed();
  }

  hit(event) {
    if(!this.data)return null;
    const r=this.canvas.getBoundingClientRect();
    const pointer=new THREE.Vector2(2*(event.clientX-r.left)/r.width-1,1-2*(event.clientY-r.top)/r.height);
    const ray=new THREE.Raycaster();
    ray.setFromCamera(pointer,this.camera);
    this.scene.updateMatrixWorld();
    const objects=this.meshes.flatMap(({mesh,overlay})=>[mesh,overlay].filter(item=>item?.visible));
    objects.push(...this.flexes.map(item=>item.mesh).filter(mesh=>mesh.visible));
    return ray.intersectObjects(objects,false)[0]||null;
  }

  clearMeasurement() {
    for(const node of this.points) {
      node.removeFromParent();node.geometry.dispose();node.material.dispose();
    }
    this.points=[];
    if(this.measureLine) {
      this.measureLine.removeFromParent();
      this.measureLine.geometry.dispose();this.measureLine.material.dispose();
      this.measureLine=null;
    }
    this.events.measurement?.(null);
    this.dirty=true;
  }

  measure(point) {
    if(this.points.length===2)this.clearMeasurement();
    const node=new THREE.Mesh(new THREE.SphereGeometry(.014,12,8),
      new THREE.MeshBasicMaterial({color:0xffc24d,depthTest:false}));
    node.position.copy(point);
    node.renderOrder=10;
    this.helpers.add(node);this.points.push(node);
    if(this.points.length===2) {
      const [a,b]=this.points.map(n=>n.position);
      this.measureLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a,b]),
        new THREE.LineBasicMaterial({color:0xffc24d,depthTest:false}));
      this.measureLine.renderOrder=10;
      this.helpers.add(this.measureLine);
      this.events.measurement?.(`${number(a.distanceTo(b))} m`);
    } else this.events.measurement?.("选择第二点");
    this.dirty=true;
  }

  bindInput() {
    const keys={w:"forward",arrowup:"forward",s:"back",arrowdown:"back",
      a:"left",arrowleft:"left",d:"right",arrowright:"right"};
    window.addEventListener("keydown",event=>{
      if(this.navigation==="walk"&&keys[event.key.toLowerCase()]&&
        !["INPUT","TEXTAREA","SELECT"].includes(event.target.tagName)) {
        this.keys.add(event.key.toLowerCase());event.preventDefault();
      }
    });
    window.addEventListener("keyup",event=>this.keys.delete(event.key.toLowerCase()));
    window.addEventListener("blur",()=>this.keys.clear());
    let down=null;
    this.canvas.addEventListener("pointerdown",event=>{
      if(event.button!==0)return;
      down={x:event.clientX,y:event.clientY,lastX:event.clientX,lastY:event.clientY};
      this.canvas.focus({preventScroll:true});
      if(this.events.manualMode?.()&&!this.measuring) {
        const hit=this.hit(event);
        if(hit&&this.events.beginDrag?.(hit.object.userData.row,hit.point.toArray())) {
          const normal=this.camera.getWorldDirection(new THREE.Vector3());
          down.dragPlane=new THREE.Plane().setFromNormalAndCoplanarPoint(normal,hit.point);
          this.events.select?.(hit.object.userData.row.key);
          this.canvas.setPointerCapture(event.pointerId);
          event.stopImmediatePropagation();
          return;
        }
      }
      const hit=event.altKey&&!this.measuring?this.hit(event):null;
      const joint=hit&&this.jointFor(hit.object.userData.row.key);
      if(joint&&this.events.canPreview?.()) {
        down.joint=joint;
        down.q=this.jointValues.get(joint.key);
        this.events.select?.(hit.object.userData.row.key);
        event.stopImmediatePropagation();
        this.canvas.setPointerCapture(event.pointerId);
      }
      if(this.navigation==="walk")this.canvas.setPointerCapture(event.pointerId);
    },true);
    this.canvas.addEventListener("pointermove",event=>{
      if(!down)return;
      if(down.dragPlane) {
        const r=this.canvas.getBoundingClientRect();
        const ray=new THREE.Raycaster();
        ray.setFromCamera(new THREE.Vector2(2*(event.clientX-r.left)/r.width-1,1-2*(event.clientY-r.top)/r.height),this.camera);
        const point=ray.ray.intersectPlane(down.dragPlane,new THREE.Vector3());
        if(point)this.events.drag?.(point.toArray());
      } else if(down.joint) {
        const delta=(event.clientX-down.x)-(event.clientY-down.y);
        const span=down.joint.range[1]-down.joint.range[0];
        this.updateJoint(down.joint,down.q+span*delta/240);
      } else if(this.navigation==="walk") {
        const vector=this.controls.target.clone().sub(this.camera.position);
        const distance=vector.length()||1;
        const azimuth=Math.atan2(vector.y,vector.x)+(down.lastX-event.clientX)*.006;
        const pitch=THREE.MathUtils.clamp(Math.asin(vector.z/distance)+(down.lastY-event.clientY)*.005,-1.3,1.3);
        this.controls.target.copy(this.camera.position).add(new THREE.Vector3(
          Math.cos(azimuth)*Math.cos(pitch),Math.sin(azimuth)*Math.cos(pitch),Math.sin(pitch)).multiplyScalar(distance));
        this.camera.lookAt(this.controls.target);this.changed();
      }
      down.lastX=event.clientX;down.lastY=event.clientY;
    });
    this.canvas.addEventListener("pointerup",event=>{
      if(!down)return;
      if(down.dragPlane)this.events.release?.();
      else if(!down.joint&&Math.hypot(event.clientX-down.x,event.clientY-down.y)<5) {
        const hit=this.hit(event);
        if(hit) {
          if(this.measuring)this.measure(hit.point);
          else this.events.select?.(hit.object.userData.row.key);
        }
      }
      down=null;
    });
    this.canvas.addEventListener("pointercancel",()=>{if(down?.dragPlane)this.events.release?.();down=null;});
    window.addEventListener("blur",()=>{if(down?.dragPlane)this.events.release?.();down=null;});
    this.keyMap=keys;
  }

  tick(now) {
    const dt=Math.min(.05,(now-this.last)/1000);
    this.last=now;
    if(this.navigation==="walk"&&this.data)
      for(const key of this.keys)this.walk(this.keyMap[key],dt*1.3);
    if(this.controls.enabled&&this.controls.update())this.dirty=true;
    if(this.dirty) {
      this.renderer.render(this.scene,this.camera);
      this.drawAxes();
      this.dirty=false;
    }
    requestAnimationFrame(t=>this.tick(t));
  }

  snapshot() {
    this.renderer.render(this.scene,this.camera);
    return this.canvas;
  }
}
