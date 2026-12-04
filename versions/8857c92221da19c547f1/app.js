import {Viewer,json} from "./viewer.js";
import {StageComparison} from "./compare.js";
import {alignment} from "./diagnostics.js";
import {Playback} from "./playback.js";
import {Workbench,stateMetrics} from "./workbench.js";

const $=id=>document.getElementById(id);
const labelOfTask={"2-3":"拉床头柜","5-2":"拖装书篮筐","3-2":"整理被子（铺开初态）",
  "bedroom-entry-open":"卧室门","2-2":"物流连通门","2-4":"搬运大件","1-1":"物流输送",
  "1-2":"厨房输送","2-1":"厨房橱柜","3-1":"擦拭","4-1":"玻璃托盘","4-2":"餐盘","5-1":"推车"};
const num=(n,p=3)=>Number.isFinite(Number(n))?Number(n).toFixed(p):"—";
const option=(value,text)=>Object.assign(document.createElement("option"),{value,textContent:text});
const button=(text,fn)=>{const b=document.createElement("button");b.type="button";b.textContent=text;b.addEventListener("click",fn);return b;};
const element=(tag,text,css)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(css)e.className=css;return e;};
const storeView=(key,value)=>{try{localStorage.setItem(key,JSON.stringify(value));}catch{}};
const readView=key=>{try{return JSON.parse(localStorage.getItem(key)||"null");}catch{return null;}};
const formatXYZ=values=>values?values.map(x=>num(x)).join(", ")+" m":"—";
const captions={basket_floor:"篮底—地板",book_basket:"书籍—篮筐",
  left_handle:"左手—把手",right_handle:"右手—把手",left_cloth:"左手—毯面",right_cloth:"右手—毯面"};

const state={catalog:null, group:null, variant:null, model:null, modelUrl:null, selected:null,
  appearance:"original", local:false, pinned:false, replay:null, milestone:false, busy:false, live:false};
const cameraButtons=Array.from(document.querySelectorAll("[data-camera]"));

let viewer,playback,workbench,comparison,noticeTimer,rememberTimer;
let experimentSession=null,experimentRunning=false,experimentToken=0;
let captureContext=null,captureImage=null;
let followRevision=null;
let loadGeneration=0;

function applyLighting() {
  viewer.lighting($("lighting-select").value);
}

async function staticTaskViews(catalog) {
  const groups=catalog.scenes;
  $("loading").hidden=true;
  const image=document.createElement("img");
  image.alt="当前任务的同机位预渲染图";
  image.style.cssText="width:100%;height:100%;object-fit:contain";
  $("viewport").prepend(image);
  $("stage-mode").textContent="正式复位预渲染";
  $("scene-select").replaceChildren(...groups.map(g=>option(g.id,g.label)));
  let serial=0;
  async function show(scene,variantId,lighting,push=false) {
    const token=++serial;
    const group=groups.find(g=>g.id===scene);
    if(!group)throw new Error("未知场景");
    const variant=variantId?group.variants.find(v=>v.id===variantId&&v.url):currentVariant(group);
    if(!variant)throw new Error("此场景没有指定的正式任务或回合");
    $("scene-select").value=scene;
    $("variant-select").replaceChildren(...group.variants.filter(v=>v.url).map(v=>option(v.id,v.task+" · "+labelOfTask[v.task])));
    $("variant-select").value=variant.id;
    $("lighting-select").value=lighting;
    image.removeAttribute("src");
    const model=await json(variant.url);
    if(token!==serial)return;
    $("scene-title").textContent=group.label;
    $("detail-variant").textContent=variant.task+" · "+labelOfTask[variant.task]+" · Seed "+variant.seed;
    $("detail-version").textContent=model.reset_sha256?.slice(0,12)||model.version;
    $("footer-state").textContent="正式复位 · 底盘 "+model.reset.base_pose_world.map(x=>Number(x).toFixed(3)).join(", ");
    image.onerror=()=>{if(serial===token)status("该任务的预渲染图读取失败",true);};
    image.src=new URL("reset-"+lighting+".png",new URL(variant.url,document.baseURI)).href;
    status("当前浏览器使用任务预渲染图");
    const url=new URL(location.href);url.searchParams.set("scene",scene);url.searchParams.set("task",variant.task);
    url.searchParams.set("episode",String(variant.episode));url.searchParams.set("lighting",lighting);
    if(push)history.pushState(null,"",url);else history.replaceState(null,"",url);
  }
  const restore=()=>{const c=linkContext(new URL(location.href).searchParams);return show(c.scene||groups[0].id,c.variant,c.lighting);};
  $("scene-select").onchange=()=>guard(()=>show($("scene-select").value,null,"ideal",true));
  $("variant-select").onchange=()=>guard(()=>show($("scene-select").value,$("variant-select").value,$("lighting-select").value,true));
  $("lighting-select").onchange=$("variant-select").onchange;
  $("restore-task").onclick=()=>guard(restore);
  window.addEventListener("popstate",()=>guard(restore));
  await restore();
}

function status(message, error=false, timeout=0) {
  clearTimeout(noticeTimer);
  $("notice").textContent=message;
  $("notice").hidden=!message;
  $("notice").classList.toggle("error",error);
  if(timeout)noticeTimer=setTimeout(()=>$("notice").hidden=true,timeout);
}

function displayMode() {
  $("stage-mode").textContent=(state.live||workbench?.packet)?"实时仿真":state.replay?"录制回放":"结构预览";
  $("nav-inspect").classList.toggle("active",!state.replay);
  $("nav-replay").classList.toggle("active",Boolean(state.replay));
}

function navigation(mode) {
  $("orbit-mode").setAttribute("aria-pressed",String(mode==="orbit"));
  $("walk-mode").setAttribute("aria-pressed",String(mode==="walk"));
  $("walk-buttons").hidden=mode!=="walk";
  $("navigation-hint").textContent=mode==="walk"?"W A S D / 方向键移动 · 拖拽转向":"拖拽环绕 · 右键平移 · 滚轮缩放";
}

function stickyView() {
  if(!state.model||state.busy)return;
  clearTimeout(rememberTimer);
  rememberTimer=setTimeout(()=>{
    sessionStorage.setItem("scene-site/recent",JSON.stringify(currentContext({pin:false})));
  },150);
}

function initViewer() {
  viewer=new Viewer($("viewport"),{
    assetError:path=>status(`材质贴图加载失败 · ${path.split("/").pop()}`,true),
    navigation,
    view:stickyView,
    select,
    canPreview:()=>!state.model?.runtime&&!state.live&&!state.replay,
    manualMode:()=>workbench?.draggingEnabled,
    beginDrag:(row,point)=>workbench?.beginDrag(row,point),
    drag:point=>workbench?.drag(point),
    release:()=>workbench?.release(),
    measurement:value=>{$("measurement").hidden=!value;$("measurement").textContent=value||"";},
    joint(j,value) {
      const input=$("joint-slider");
      const reading=$("joint-value");
      if(input?.dataset.key===j.key) {
        input.value=String(value);
      }
      if(reading?.dataset.key===j.key)reading.textContent=qLabel(j,value);
      const row=viewer.rows.get(state.selected);
      if(row&&$("selected-position"))$("selected-position").textContent=formatXYZ(viewer.worldPosition(row));
      stickyView();
    },
  });
  playback=new Playback(viewer,cameraButtons,onFrame,player=>{
    $("play").textContent=player.playing?"暂停":"播放";
  });
  workbench=new Workbench(viewer,(mode)=>setAppearance(mode),status);
}

function allDefaults() {
  const groups=state.catalog.scenes;
  return groups.find(g=>g.id==="bedroom"&&g.variants.some(v=>v.url))||groups.find(g=>g.variants.some(v=>v.url));
}

function currentVariant(group,id) {
  return group.variants.find(v=>v.id===id&&v.url)||
    group.variants.find(v=>v.task===group.default_task&&v.url)||group.variants.find(v=>v.url);
}

function fillNavigation() {
  $("scene-select").replaceChildren(...state.catalog.scenes.map(g=>{
    const o=option(g.id,g.label);
    o.disabled=!g.variants.some(v=>v.url);return o;
  }));
  $("scene-select").value=state.group.id;
  $("variant-select").replaceChildren(...state.group.variants.map(v=>{
    const o=option(v.id,`${v.task} · ${labelOfTask[v.task]||v.task} · ${v.episode}`);
    if(!v.url){o.disabled=true;o.title=v.error||"当前不可用";}
    return o;
  }));
  $("variant-select").value=state.variant.id;
  fillReplays();
  comparison.open(state.catalog.ue_evidence?.[state.group.id],state.group.label);
}

function fillReplays() {
  const rows=state.catalog.replays.filter(r=>r.variant.id===state.variant.id&&r.version===state.model.version);
  $("replay-select").replaceChildren(option("","选择回放"),...rows.map(r=>{
    const active=state.group.variants.find(v=>v.id===r.variant.id);
    const suffix=active?.version!==r.version?` · 历史 ${r.version.slice(0,7)}`:"";
    return option(r.url,`${r.variant.task} · ${r.title}${suffix}`);
  }));
  $("replay-select").value=state.replay?.url||"";
  if(!state.replay)$("record-description").textContent=rows.length?"选择一条运行记录":"此场景暂无已录制回放";
}

async function loadVariant(group,variant,{context=null,record=null,url=null}={}) {
  if(!variant?.url)throw new Error("该场景变体的正式初态不可用");
  const generation=++loadGeneration;
  stopExperiment(false);
  workbench.detach();
  playback.close();
  state.replay=null;
  state.group=group;state.variant=variant;state.pinned=Boolean(url&&url!==variant.url);
  state.busy=true;
  const preview = new URL(context?.lighting === "fixtures" ? "reset-fixtures.png" : "reset-ideal.png",
    new URL(url || variant.url, document.baseURI));
  $("loading").style.backgroundImage = `url("${preview.href}")`;
  $("loading").textContent="正在加载交互模型";
  $("loading").hidden=false;
  $("feedback").disabled=true;
  try {
    const address=url||variant.url;
    const model=await json(address);
    if(generation!==loadGeneration)return;
    if(model.variant.id!==variant.id||model.variant.scene!==group.id)throw new Error("模型变体与链接不匹配");
    await viewer.open(model,address,()=>generation===loadGeneration);
    if(generation!==loadGeneration)return;
    $("lighting-select").value=context?.lighting||$("lighting-select").value||"ideal";
    applyLighting();
    state.model=model;
    state.modelUrl=address;
    $("scene-title").textContent=group.label;
    $("scene-crumb").textContent=group.label;
    $("detail-variant").textContent=`${variant.task} · Episode ${variant.episode} · Seed ${variant.seed}`;
    $("detail-version").textContent=model.version.slice(0,12);
    $("detail-version").title=model.version;
    $("latest").hidden=!state.pinned&&!record;
    $("version-note").textContent=state.pinned?"历史模型":model.public?"已审 UE 原网格 · 连续任务待验收":model.ue_version?`UE ${model.ue_version.slice(0,8)}`:"";
    $("footer-state").textContent=`${model.backends?.rigid==="warp"?"MuJoCo Warp":"MuJoCo"} · ${model.reset.robot_profile}`;
    $("presets").replaceChildren(...model.presets.map(p=>button(p.label,e=>{
      for(const b of $("presets").querySelectorAll("button"))b.classList.toggle("active",b===e.currentTarget);
      if(model.runtime&&(state.appearance==="physical"||state.appearance==="contacts"))setAppearance("original");
      viewer.preset(p);
    })));
    const defaultView=model.presets.find(p=>p.id==="reset")||model.presets.find(p=>p.id==="overview")||model.presets[0];
    viewer.preset(defaultView);
    if(model.runtime)setAppearance("original");
    if(context?.view)viewer.applyView(context.view);
    if(context?.appearance)setAppearance(context.appearance);
    if(context?.walls!==undefined)$("hide-walls").checked=context.walls;
    if(context?.robot!==undefined)$("hide-robot").checked=context.robot;
    $("bedding-visibility").hidden=model.variant.scene!=="bedroom";
    $("hide-bedding").checked=Boolean(context?.bedding);
    applyAppearance();
    if(!record&&context?.joints) {
      for(const body of model.bodies)for(const j of body.joints) {
        if(j.preview&&Number.isFinite(context.joints[j.key]))viewer.updateJoint(j,context.joints[j.key]);
      }
    }
    $("object-search").value="";
    state.selected=null;
    const replaySubject=record&&{
      "2-3":"geom:drawer_handle_visual","3-2":"body:duvet","5-2":"body:laundry_basket",
    }[variant.task];
    select(context?.selected||replaySubject||model.controls?.objects[0]?.id||
      Object.keys(model.focus).find(key=>key==="body:desk_drawer")||Object.keys(model.focus)[0]);
    $("timeline").hidden=true;
    $("metrics").hidden=true;
    if(record) {
      await playback.open(record.url);
      state.replay=record;
      $("timeline").hidden=false;
      $("metrics").hidden=false;
      $("record-description").textContent=playback.meta.method+" · "+verdictLabel(playback.meta.verdict);
      $("playhead").max=String(Math.round(playback.duration*1000));
      const markList=playback.mark();
      $("markers").replaceChildren(...markList.map(mark=>button(`${mark.label} · ${num(mark.time,2)} s`,
        ()=>{playback.pause();void playback.seek(mark.index);})));
      if(context?.camera)playback.setCamera(context.camera);
      const time=Number(context?.time_s);
      await playback.seek(Number.isFinite(time)?playback.nearest(time):0);
      if (model.runtime && !context?.view && !record.id.startsWith("floating-")) {
        const target={"bedroom-drawer":"body:bedside_drawer","bedroom-blanket":"flex:blanket",
          "logistics-door":"body:connecting_door","supermarket-cart":"body:shopping_cart"}[record.id]
          || (group.id==="kitchen"?"body:open_glass":null);
        if (group.id==="bedroom"||group.id==="logistics") setAppearance("physical");
        if(target) viewer.focus(target,{distance:group.id==="kitchen"?.9:group.id==="bedroom"?1.9:2.7});
      }
      $("latest").hidden=false;
      select(state.selected);
    }
    fillNavigation();
    displayMode();
    updateExperiment();
    workbench.attach(model,record);
    $("experiment").hidden=true;
    $("physics-tab").hidden=Boolean(model.runtime&&(!state.local||record));
    $("physics-tab").textContent=model.runtime?"实时仿真":"实时实验";
    if(model.runtime)inspectTab(state.local&&!record);
    $("cameras-placeholder").hidden=Boolean(model.runtime);
    for(const card of $("scene-cards").querySelectorAll("[data-scene]")) {
      if(card.dataset.scene===group.id)card.setAttribute("aria-current","page");
      else card.removeAttribute("aria-current");
    }
    const link=new URL(location.href);
    if(!link.searchParams.has("ref")) {
      link.searchParams.set("scene",group.id);
      link.searchParams.set("task",variant.task);
      link.searchParams.set("episode",String(variant.episode));
      link.searchParams.set("lighting",$("lighting-select").value);
      if(record)link.searchParams.set("replay",record.id);else link.searchParams.delete("replay");
      if(context?.navigate)history.pushState(null,"",link);else history.replaceState(null,"",link);
    }
    $("feedback").disabled=false;
  } finally {
    if(generation===loadGeneration){$("loading").hidden=true;state.busy=false;}
  }
  stickyView();
}

function select(key) {
  const row=key&&viewer.rows.get(key);
  state.selected=row?.key||null;
  viewer.select(state.selected);
  listObjects();
  inspect(row);
  if (row) comparison.object(row,state.model.bodies[row.body],$("inspector"));
  stickyView();
}

function listObjects() {
  const value=$("object-search").value.toLowerCase().trim();
  const rows=value?Array.from(viewer.rows.values()).filter(row=>
    (!row.robot&&`${row.label||row.name} ${row.key}`.toLowerCase().includes(value))).slice(0,70):
    Object.keys(state.model.focus).map(k=>viewer.rows.get(k)).filter(Boolean);
  $("objects").replaceChildren(...rows.map(row=>{
    const b=button(row.label||row.name,()=>select(row.key));
    b.classList.toggle("selected",row.key===state.selected);
    b.title=row.key;return b;
  }));
}

function fields(pairs) {
  const list=element("dl");
  for(const entry of pairs) {
    const [label,value,css,id]=entry;
    if(value===null||value===undefined)continue;
    const row=element("div");
    const right=element("dd",value,css);
    if(id)right.id=id;
    row.append(element("dt",label),right);list.append(row);
  }
  return list;
}

function inspect(row) {
  const panel=$("inspector");
  if(!row) {
    panel.replaceChildren(element("p","点选场景内任一物体。","muted"));
    return;
  }
  const h=element("div",null,"inspection-title");
  const b=button("复制标识",()=>copy(row.key).then(ok=>status(ok?"已复制部件标识":row.key,false,1800)));
  h.append(element("h2",row.label||row.name),b);
  const heading=element("code",row.key,"object-key");
  const parent=row.body!==undefined?state.model.bodies[row.body]:null;
  const friction=row.parameters;
  const measured=row.dimensions_m;
  const parts=[h,heading,fields([
    ["模型层级",parent?parent.label:undefined],
    [row.key.startsWith("flex:")?"复位包围尺寸":"尺寸",measured?measured.map(x=>num(x)).join(" × ")+" m":null],
    ["世界坐标",formatXYZ(viewer.worldPosition(row)),null,"selected-position"],["源模型",row.source,"source"],
    ["刚体质量",row.mass_kg!=null?`${num(row.mass_kg)} kg · 编译值`:null],
    ["滑动摩擦",friction?num(friction.sliding_friction)+" · 无量纲 · 此 geom":null],
    ["扭转摩擦",friction?num(friction.torsional_friction_m)+" m":null],
    ["滚动摩擦",friction?num(friction.rolling_friction_m)+" m":null],
    ["公开外观",row.substitution?"授权替代（见资产许可）":null],
    ["碰撞半径",row.radius_m!=null?`${num(row.radius_m)} m`:null],
  ])];
  if(parent&&parent.key!==row.key)parts.push(button("定位所属刚体",()=>select(parent.key)));
  const lineage=[row.key];
  for(let owner=parent||(row.key.startsWith("body:")?state.model.bodies[row.parent]:null);
      owner;owner=state.model.bodies[owner.parent]) {
    lineage.push(owner.key);
  }
  const reference=lineage.map(key=>state.model.references?.find(r=>r.selectors.includes(key)))
    .find(part=>part?.references.length);
  if(reference) {
    const section=element("section",null,"joint-panel");
    section.append(element("h3","实物参考"));
    for(const ref of reference.references) {
      const link=element("a",ref.title);
      link.href=ref.url;
      link.target="_blank";
      link.rel="noopener noreferrer";
      link.title=ref.scope;
      const row=element("p");row.append(link);
      section.append(row);
    }
    parts.push(section);
  }
  const children=state.model.bodies.filter(b=>b.parent===row.index&&row.key.startsWith("body:")&&state.model.focus[b.key]);
  if(children.length) {
    const group=element("div",null,"experiment-actions");
    for(const child of children)group.append(button(child.label,()=>select(child.key)));
    parts.push(group);
  }
  const joint=viewer.jointFor(row.key);
  if(joint) {
    const jointPane=element("section",null,"joint-panel");
    const mode=state.replay?"录制回放":state.live||workbench?.packet?"实时仿真":"检查";
    const parameter=Object.values(workbench?.packet?.physics.parameters||{}).find(row=>row.path[0]==="joint"&&row.path[1]===joint.name);
    jointPane.append(element("h3","关节 · "+mode),element("code",joint.name),fields([
      ["世界轴",joint.axis_world.map(n=>num(n,2)).join(", ")],
      ["限位",joint.range.map(n=>qLabel(joint,n)).join(" 至 ")],
      ["阻尼",num(parameter?.value??joint.damping)+" "+(joint.type==="slide"?"N·s/m":"N·m·s/rad")],
      ["干摩擦",num(joint.friction_loss)+" "+(joint.type==="slide"?"N":"N·m")],
      ["参数来源",joint.source,"source"],
    ]));
    const line=element("label",null,"range");
    line.append(element("span","开合位置"));
    const value=element("output",qLabel(joint,viewer.jointValues.get(joint.key)));
    value.id="joint-value";
    value.dataset.key=joint.key;
    line.append(value);
    const input=element("input");
    input.id="joint-slider";input.dataset.key=joint.key;input.type="range";
    input.min=joint.range[0];input.max=joint.range[1];input.step=joint.type==="slide"?.001:.003;
    input.value=viewer.jointValues.get(joint.key);
    input.setAttribute("aria-label",joint.name+" 开合位置");
    input.disabled=state.live||Boolean(state.replay)||Boolean(state.model.runtime);
    input.addEventListener("input",()=>viewer.updateJoint(joint,input.value));
    if(!state.model.runtime)line.append(input);
    jointPane.append(line);
    if(!input.disabled) {
      const actions=element("div",null,"experiment-actions");
      const t=joint.range.reduce((a,b)=>Math.abs(a)>Math.abs(b)?a:b);
      actions.append(button("全开",()=>viewer.updateJoint(joint,t)),button("关闭",()=>viewer.updateJoint(joint,0)));
      jointPane.append(actions,element("p","拖动滑杆，或按住 Alt 拖动部件。","muted"));
    }
    parts.push(jointPane);
  }
  panel.replaceChildren(...parts);
}

function qLabel(joint,value) {
  return joint.type==="hinge"?num(Number(value)*180/Math.PI,1)+"°":num(value)+" m";
}

function setAppearance(mode) {
  if(!["original","white","collision","collision-only","physical","contacts"].includes(mode))return;
  state.appearance=mode;
  for(const b of $("appearance").querySelectorAll("button"))b.setAttribute("aria-pressed",String(b.dataset.mode===mode));
  applyAppearance();
}

function applyAppearance() {
  viewer.appearance(state.appearance,$("hide-walls").checked,$("hide-robot").checked,$("hide-bedding").checked);
  stickyView();
}

function verdictLabel(result) {
  return result?.[0]==="success"?"正式判定通过":result?.[0]==="fixture"?"夹具记录":result?.[0]==="failure"?"正式判定失败":"未完成正式判定";
}

function onFrame(player,hasVideo) {
  if(state.model?.runtime) {
    const frame=player.frame;
    $("playhead").value=String(Math.round(frame.time_s*1000));
    $("time-readout").textContent=`${num(frame.time_s)} s`;
    viewer.showContacts(frame.contacts);
    stateMetrics(frame,$("frame-metrics"));
    $("frame-metrics").classList.add("metric-grid");
    $("contact-list").textContent=frame.phase;
    displayMode();
    return;
  }
  const frame=player.frame;
  $("time-readout").textContent=num(frame.time_s)+" s";
  $("playhead").value=String(Math.round(frame.time_s*1000));
  $("playhead").setAttribute("aria-valuetext",num(frame.time_s)+" 秒");
  $("time-readout").dataset.frame=String(player.index);
  $("camera-note").textContent=hasVideo?
    (player.meta.rgb_kind==="public_proxies"?
      "公开授权替代画面 · 原相机投影与该帧同步":"正式观测管线 · 三路 RGB 与三维状态同一仿真时刻"):
    "此帧暂无 RGB，三维状态和指标可检查。";
  const m=frame.metrics;
  const values=[["阶段",frame.phase],["仿真时间",num(frame.time_s)+" s"]];
  if("drawer_m" in m)values.push(["抽屉开度",num(m.drawer_m)+" m"]);
  if(m.handle_normal_load_n)for(const [name,value] of Object.entries(m.handle_normal_load_n))
    values.push([name==="left"?"左手把手法向力":"右手把手法向力",num(value,2)+" N"]);
  if("basket_xyz_m" in m)values.push(["篮筐位置",formatXYZ(m.basket_xyz_m)],
    ["与目标距离",num(m.goal_distance_m)+" m"],["篮底接地支持",num(m.basket_floor_normal_n,2)+" N"],
    ["书籍",m.books_retained?"十本在筐内":"存在越界"],["倾角",num(m.basket_tilt_deg,2)+"°"]);
  if("max_edge_strain" in m) {
    const grasp=text=>text==null?"夹具段":text?"已建立":"未建立";
    values.push(["最大边应变",num(m.max_edge_strain*100,2)+" %"],["任务阈值",num(m.threshold*100,1)+" %"],
      ["覆盖率",num(m.coverage*100,1)+" %"],["左手抓取",grasp(m.grasp_left)],["右手抓取",grasp(m.grasp_right)]);
  }
  if(frame.verdict)values.push(["结果",verdictLabel(frame.verdict)]);
  if(m.terminal_collision) {
    const collision=m.terminal_collision;
    values.push(["禁止碰撞",collision.geoms.join(" ↔ ")]);
    if(Number.isFinite(collision.force_n))values.push(["碰撞法向力",num(collision.force_n,2)+" N"]);
  }
  const peak=frame.markers.includes("最大边应变")&&viewer.edge.visible;
  if(peak)values.push(["高亮布边",m.edge.join(" ↔ ")]);
  $("frame-metrics").replaceChildren(fields(values));
  if(peak)$("frame-metrics").append(button("定位布边",()=>viewer.focusEdge()));
  const groups=frame.contacts.reduce((out,c)=>{(out[c.kind]??=[]).push(c);return out;},{});
  const details=Object.entries(groups).map(([key,contacts])=>{
    const d=element("details");
    d.append(element("summary",(captions[key]||key)+` · ${contacts.length}`));
    d.append(...contacts.slice(0,6).map(c=>element("p",c.objects.join(" ↔ ")+" · "+num(c.force_n,3)+" N")));
    return d;
  });
  if(!details.length&&!m.terminal_collision)details.push(element("p","此帧无关联接触样本。"));
  $("contact-list").replaceChildren(...details);
  const row=viewer.rows.get(state.selected);
  if(row&&$("selected-position"))$("selected-position").textContent=formatXYZ(viewer.worldPosition(row));
  stickyView();
}

function currentContext({pin=true}={}) {
  const joints={};
  if(!state.replay)for(const b of state.model.bodies)for(const j of b.joints) {
    const value=viewer.jointValues.get(j.key);
    if(j.preview&&Number.isFinite(value)&&Math.abs(value-j.q_reset)>.00001)joints[j.key]=value;
  }
  return {schema:1,scene:state.group.id,variant:state.variant.id,seed:state.variant.seed,
    version:pin||state.replay||state.pinned?state.model.version:undefined,observed_version:state.model.version,
    view:viewer.view(),selected:state.selected,appearance:state.appearance,
    walls:$("hide-walls").checked,robot:$("hide-robot").checked,bedding:$("hide-bedding").checked,joints,
    replay:state.replay?.url,task:state.variant.task,
    time_s:playback.frame?.time_s??(state.live?state.lastExperiment?.time_s:state.model.reset_time_s),
    frame:state.replay?playback.index:undefined,camera:playback.camera,
    experiment:state.live?state.lastExperiment:undefined};
}

function encode(value) {
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
}

function decode(value) {
  if(!value||value.length>9000)return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value.replaceAll("-","+").replaceAll("_","/")),
      c=>c.charCodeAt(0))));
  }catch{return null;}
}

function shareURL(ctx) {
  const url=new URL(location.href);
  url.search="";
  url.hash="";
  url.searchParams.set("ref",encode(ctx));
  return url.href;
}

async function restoreContext(ctx) {
  const group=ctx?.scene?state.catalog.scenes.find(s=>s.id===ctx.scene):allDefaults();
  if(!group)throw new Error("当前构建没有可加载的场景");
  const variant=ctx?.variant?group.variants.find(v=>v.id===ctx.variant&&v.url):currentVariant(group);
  if(!variant)throw new Error("此场景没有链接指定的正式任务或回合");
  const choices=ctx?.replay?state.catalog.replays.filter(r=>r.variant.scene===group.id&&r.variant.id===variant.id&&(r.url===ctx.replay||r.id===ctx.replay)):[];
  const record=choices.find(r=>r.version===variant.version)||null;
  if(ctx?.replay&&!record)throw new Error("此构建未包含反馈链接指定的回放记录");
  const exact=record?currentVariant(group,record.variant.id):variant;
  let url=record?.scene_url;
  if(!url&&ctx?.version&&ctx.version!==exact.version&&/^[a-f0-9]{24}$/.test(ctx.version)) {
    url=`data/scenes/${group.id}/${exact.id}/${ctx.version}/scene.json`;
  }
  await loadVariant(group,exact,{context:ctx,record,url});
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text);return true; }
  catch {
    const area=element("textarea");
    area.value=text; document.body.append(area);area.select();
    const done=document.execCommand("copy");
    area.remove();return done;
  }
}

function download(blob,name) {
  const url=URL.createObjectURL(blob);
  const a=element("a");a.href=url;a.download=name;
  a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function snapshot(ctx) {
  const stage=viewer.snapshot();
  const canvas=element("canvas");
  const scale=Math.min(1.6,1300/stage.width);
  const rgb=ctx.replay?cameraButtons.map(b=>b.querySelector("canvas")).filter(c=>Number(c.dataset.time)===ctx.time_s):[];
  canvas.width=Math.round(stage.width*scale);
  const stageHeight=Math.round(stage.height*scale);
  const band=rgb.length?Math.round(canvas.width/5):0;
  canvas.height=stageHeight+band+38;
  const draw=canvas.getContext("2d");
  draw.fillStyle="#142e27";draw.fillRect(0,0,canvas.width,canvas.height);
  draw.drawImage(stage,0,0,canvas.width,stageHeight);
  if(band)rgb.forEach((c,i)=> {
    const w=canvas.width/rgb.length;
    const size=Math.min(w/c.width,band/c.height);
    draw.drawImage(c,i*w,stageHeight,c.width*size,c.height*size);
  });
  draw.fillStyle="#eff8ee";draw.font="14px monospace";
  draw.fillText(`${ctx.scene}  ${ctx.variant}  ${ctx.version.slice(0,12)}${ctx.replay?"  "+num(ctx.time_s)+" s":""}`,
    10,canvas.height-12);
  return canvas;
}

function openFeedback() {
  if(!state.model)return;
  playback.pause();
  const ctx=currentContext();
  captureContext=ctx;
  captureImage=snapshot(ctx);
  $("feedback-link").value=shareURL(ctx);
  $("feedback-context").textContent=`${state.group.label} · ${ctx.variant} · ${ctx.selected||"未选部件"}${ctx.replay?" · "+num(ctx.time_s)+" s":""}`;
  $("feedback-note").value="";
  $("feedback-status").textContent="";
  $("feedback-dialog").showModal();
}

function feedbackText() {
  const c=captureContext;
  const row=viewer.rows.get(c.selected);
  const note=$("feedback-note").value.trim();
  return `## 场景验收反馈\n\n${note||"请检查这一视角中的部件。"}\n\n`+
    `- 场景 ${c.scene}，正式变体 ${c.variant}，seed ${c.seed}\n- 版本 ${c.version}\n`+
    `- 部件 ${c.selected||"未选"}${row?.source?" · "+row.source:""}\n- 视角 ${JSON.stringify(c.view)}\n`+
    `- 任务 ${c.task}，${c.replay?`第 ${c.frame} 帧`:c.experiment?"本地实时仿真":"结构预览"}，`+
    `${Number.isFinite(c.time_s)?"仿真时间 "+num(c.time_s)+" s":"正式复位时刻"}${c.camera?"，"+c.camera:""}\n`+
    (c.experiment?`- 实验 ${JSON.stringify(c.experiment)}\n`:"")+
    `\n[恢复视角与帧](${$("feedback-link").value})\n`;
}

async function licenses() {
  const url=new URL(state.model.asset_manifest,new URL(state.modelUrl,document.baseURI));
  const data=await json(url);
  $("license-summary").textContent=data.policy;
  const rows=data.assets.map(item=>{
    const p=element("article",null,"asset");
    const type={included:"已纳入","bounds-proxy":"公开包使用几何包络",excluded:"已排除"}[item.treatment];
    p.append(element("strong",item.resource+" · "+type),element("code",item.path),element("p",
      (item.attribution?item.attribution+" · ":"")+item.license));
    if(item.license_url) {
      const link=element("a","许可证");
      link.href=item.license_url;link.target="_blank";link.rel="noopener noreferrer";
      p.append(link);
    }
    return p;
  });
  $("asset-rows").replaceChildren(...rows);
  $("license-dialog").showModal();
}

function updateExperiment() {
  const available=state.local&&!state.model.public&&!state.replay&&!state.pinned&&
    state.variant.scene==="bedroom"&&state.variant.id==="2-3.0";
  $("live-availability").textContent=available?"本地后端已连接 · 起滑判据 0.001 m":
    state.local?"切换到卧室当前版本的 2-3 初态以连接实验。":"静态站点 · 连接本地后端后可施力";
  $("local-experiment-link").hidden=state.local;
  $("force").disabled=!available;
  $("experiment-pull").disabled=!available;
  $("experiment-release").disabled=!available;
  $("experiment-reset").disabled=!available;
}

async function experiment(action,token=experimentToken) {
  const version=state.model.version;
  const response=await fetch("/api/experiment",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({action,version,session:experimentSession,force_n:Number($("force").value)})});
  const data=await response.json();
  if(token!==experimentToken||state.model.version!==version||state.busy||state.replay)return;
  if(!response.ok)throw new Error(data.error||"本地实验请求失败");
  experimentSession=data.session;
  state.live=true;
  state.lastExperiment={"force_n":data.force_n,"position_m":data.position_m,"time_s":data.time_s};
  viewer.updateJoint(viewer.jointFor("body:desk_drawer"),data.position_m);
  $("live-data").replaceChildren(fields([
    ["施力",num(data.force_n,2)+" N"],["全开方向位置",num(data.position_m)+" m"],
    ["相对复位位移",num(data.displacement_m,5)+" m"],["仿真时间",num(data.time_s)+" s"],
    ["起滑",data.onset?`${num(data.onset.force_n,2)} N · ${num(data.onset.time_s)} s`:"未达到 0.001 m"],
  ]));
  displayMode();
  return true;
}

function stopExperiment(resetPose=true) {
  ++experimentToken;
  experimentRunning=false;
  experimentSession=null;
  state.live=false;
  state.lastExperiment=null;
  if(resetPose&&viewer?.data&&!state.replay)viewer.resetPose();
}

async function startExperiment() {
  if(experimentRunning)return;
  const token=++experimentToken;
  experimentRunning=true;
  try {
    if(!experimentSession)await experiment("reset",token);
    while(experimentRunning&&token===experimentToken&&state.live) {
      await experiment("step",token);
      if(!experimentRunning||token!==experimentToken)break;
      await new Promise(resolve=>setTimeout(resolve,40));
    }
  } catch(error) {status(error.message,true);}
  finally { if(token===experimentToken)experimentRunning=false; }
}

async function releaseExperiment() {
  const token=++experimentToken;
  experimentRunning=false;
  if(!experimentSession)return;
  for(let i=0;i<6&&token===experimentToken;i++)await experiment("release",token);
}

function inspectTab(open) {
  $("inspect-tab").setAttribute("aria-pressed",String(!open));
  $("physics-tab").setAttribute("aria-pressed",String(open));
  $("inspector").hidden=open;
  if(state.model?.runtime) {
    $("live-panel").hidden=!open||Boolean(state.replay)||!state.local;
    if(!open)select(state.selected);
    return;
  }
  $("experiment").hidden=!open;
  if(!open){ stopExperiment(state.live);displayMode();select(state.selected); }
}

async function poll() {
  try {
    if(!state.catalog||state.busy)return;
    const [catalog,dev]=await Promise.all([json("./data/catalog.json"),json("./api/status")]);
    if(dev.error)status(dev.error,true);
    if(catalog.revision===followRevision)return;
    followRevision=catalog.revision;
    state.catalog=catalog;
    const group=catalog.scenes.find(s=>s.id===state.group.id);
    const variant=group?.variants.find(v=>v.id===state.variant.id);
    if(!group||!variant?.url)return;
    if(state.replay||state.pinned) {
      if(variant.version!==state.model.version) {
        $("version-note").textContent="有更新版本";
        $("latest").hidden=false;
      }
      fillReplays();
    }else if(variant.version!==state.model.version) {
      await loadVariant(group,variant,{context:currentContext({pin:false})});
      status("正式模型已更新，保留当前视角。",false,2300);
    }else{
      fillReplays();
    }
  }catch(error){status(error.message,true);}
}

function bindUI() {
  $("restore-task").addEventListener("click",()=>guard(()=>loadVariant(state.group,state.variant)));
  $("lighting-select").addEventListener("change",()=>{
    applyLighting();
    const link=new URL(location.href);link.searchParams.set("lighting",$("lighting-select").value);
    history.pushState(null,"",link);
  });
  $("water-mode").onchange=event=>viewer.setWaterMode(event.target.value);
  $("focus-object").onclick=()=>viewer.focus(state.selected);
  document.addEventListener("keydown",event=>{
    if(!state.model||["INPUT","SELECT","TEXTAREA"].includes(event.target.tagName))return;
    if(event.key.toLowerCase()==="f") viewer.focus(state.selected);
    const id={"1":"overview","2":"layout","3":"task"}[event.key];
    const pose=state.model.presets.find(p=>p.id===id);
    if(pose) { if(state.model.runtime)setAppearance("original"); viewer.preset(pose); }
  });
  $("scene-select").addEventListener("change",e=>void alignment(e.target.value,null,false));
  $("scene-select").addEventListener("change",e=>guard(async()=>{
    const group=state.catalog.scenes.find(g=>g.id===e.target.value);
    await loadVariant(group,currentVariant(group),{context:{navigate:true,lighting:"ideal"}});
    clearLink();
  }));
  $("variant-select").addEventListener("change",e=>guard(async()=>{
    await loadVariant(state.group,currentVariant(state.group,e.target.value),{context:{navigate:true}});
    clearLink();
  }));
  $("replay-select").addEventListener("change",e=>guard(async()=>{
    const record=state.catalog.replays.find(r=>r.url===e.target.value);
    if(!record){await openLatest();return;}
    const variant=currentVariant(state.group,record.variant.id);
    await loadVariant(state.group,variant,{record,url:record.scene_url,
      context:state.model.runtime?null:{view:viewer.view(),appearance:state.appearance}});
    clearLink();
  }));
  $("nav-inspect").addEventListener("click",()=>guard(openLatest));
  $("nav-replay").addEventListener("click",()=>{
    $("replay-section").scrollIntoView({behavior:"smooth",block:"nearest"});
    $("replay-select").focus();
  });
  $("nav-license").addEventListener("click",()=>guard(licenses));
  $("latest").addEventListener("click",()=>guard(openLatest));
  $("hide-walls").addEventListener("change",applyAppearance);
  $("hide-robot").addEventListener("change",applyAppearance);
  $("hide-bedding").addEventListener("change",applyAppearance);
  $("show-bounds").addEventListener("change",e=>{viewer.showBounds=e.target.checked;viewer.refreshBox();});
  $("appearance").addEventListener("click",e=>e.target.dataset.mode&&setAppearance(e.target.dataset.mode));
  $("measure").addEventListener("click",()=>{
    viewer.measuring=!viewer.measuring;
    viewer.clearMeasurement();
    $("measure").setAttribute("aria-pressed",String(viewer.measuring));
    if(viewer.measuring){$("measurement").hidden=false;$("measurement").textContent="选择第一点";}
  });
  $("orbit-mode").addEventListener("click",()=>viewer.setNavigation("orbit"));
  $("walk-mode").addEventListener("click",()=>viewer.setNavigation("walk"));
  for(const control of document.querySelectorAll("[data-walk]"))
    control.addEventListener("click",()=>viewer.walk(control.dataset.walk,.32));
  $("object-search").addEventListener("input",listObjects);
  $("save-view").addEventListener("click",()=>{
    storeView("scene-site/view/"+state.group.id,viewer.view());
    status("已保存当前视角",false,2300);
  });
  $("restore-view").addEventListener("click",()=>{
    const saved=readView("scene-site/view/"+state.group.id);
    if(saved) {
      for(const b of $("presets").querySelectorAll("button"))b.classList.remove("active");
      viewer.applyView(saved);
    } else status("此场景还没有保存视角。",false,1700);
  });
  $("play").addEventListener("click",()=>playback.playing?playback.pause():playback.play(()=>Number($("speed").value)));
  $("playhead").addEventListener("input",e=>{playback.pause();void playback.seek(playback.nearest(Number(e.target.value)/1000));});
  $("step-forward").addEventListener("click",()=>{playback.pause();void playback.seek(playback.index+1);});
  $("step-back").addEventListener("click",()=>{playback.pause();void playback.seek(playback.index-1);});
  for(const b of cameraButtons)b.addEventListener("click",()=>{playback.setCamera(b.dataset.camera);stickyView();});
  $("inspect-tab").addEventListener("click",()=>inspectTab(false));
  $("physics-tab").addEventListener("click",()=>inspectTab(true));
  $("force").addEventListener("input",e=>$("force-value").textContent=num(e.target.value,2)+" N");
  $("experiment-reset").addEventListener("click",()=>guard(async()=>{
    ++experimentToken;experimentRunning=false;
    if(await experiment("reset"))select("body:desk_drawer");
  }));
  $("experiment-pull").addEventListener("click",()=>void startExperiment());
  $("experiment-release").addEventListener("click",()=>guard(releaseExperiment));
  $("feedback").addEventListener("click",openFeedback);
  $("copy-feedback").addEventListener("click",()=>guard(async()=>{
    const ok=await copy(feedbackText());
    $("feedback-status").textContent=ok?"反馈和恢复链接已复制。":"复制失败。可用下载反馈。";
  }));
  $("download-feedback").addEventListener("click",()=>download(new Blob([feedbackText()],{type:"text/markdown;charset=utf-8"}),"scene-feedback.md"));
  $("save-screenshot").addEventListener("click",()=>captureImage.toBlob(blob=>{
    if(blob)download(blob,`scene-${captureContext.scene}-${captureContext.version.slice(0,8)}.png`);
  }));
  for(const b of document.querySelectorAll("[data-close]"))b.addEventListener("click",()=>$(b.dataset.close).close());
}

async function openLatest() {
  const group=state.catalog.scenes.find(s=>s.id===state.group.id);
  await loadVariant(group,currentVariant(group,state.variant.id),{context:currentContext({pin:false})});
  clearLink();
}

function clearLink() {
  if(new URL(location.href).searchParams.has("ref"))history.replaceState(null,"",location.pathname);
}

async function guard(action) {
  try {await action();}catch(error) {status(error.message,true);}
}

async function start() {
  const params=new URL(location.href).searchParams;
  const onDiagnosticScene=(scene,id)=>alignment(scene,id,params.has("diagnostic"));
  const diagnosticObject=onDiagnosticScene(params.get("scene")||"bedroom",params.get("object"));
  comparison=new StageComparison();
  const catalog=await json("./data/catalog.json");
  try{initViewer();}catch(error){
    if(!/webgl|context/i.test(error.message))throw error;
    return staticTaskViews(catalog);
  }
  bindUI();
  const capabilities=catalog.public?null:await json("./api/status").catch(()=>null);
  state.catalog=catalog;
  state.local=Boolean(capabilities?.local&&!catalog.public);
  workbench.configure(capabilities);
  followRevision=catalog.revision;
  $("connection-dot").classList.toggle("local",state.local);
  $("connection-label").textContent=state.local?"本地开发中":catalog.public?"公开静态版":"静态预览";
  $("scene-library").hidden=false;
  $("library-mode").textContent=state.local?"连接工作站，检查实时物理与可重复动作。":"打开场景，播放来自正式仿真的状态记录。";
  $("scene-cards").replaceChildren(...catalog.scenes.map(scene=>{
    const card=element("a",null,"scene-card");card.href=`?scene=${encodeURIComponent(scene.id)}`;card.dataset.scene=scene.id;
    card.append(element("strong",scene.label),element("small",state.local?"实时检查与回放":"三维场景与回放"));
    return card;
  }));
  let ctx=decode(params.get("ref"));
  if(params.has("scene")&&!ctx)ctx=linkContext(params);
  if(!ctx&&!catalog.runtime){
    try{ctx=JSON.parse(sessionStorage.getItem("scene-site/recent")||"null");}catch{}
  }
  try{await restoreContext(ctx);}
  catch(error) {
    status(error.message,true);
  }
  if(params.has("diagnostic")&&state.model) {
    const requested=params.get("view")==="top"?"layout":params.get("view")||"task";
    const camera=state.model.presets.find(row=>row.id===requested);
    if(camera)viewer.preset(camera);
    if(params.get("layer")==="collision")setAppearance("collision-only");
    if(params.get("layer")==="overlay")setAppearance("collision");
    const finding=await diagnosticObject;
    const objectKey=finding?.web_object_ids.find(key=>viewer.rows.has(key));
    if(objectKey)select(objectKey);
  }
  if(state.local)setInterval(poll,1850);
}
function linkContext(params) {
  const lighting=params.get("lighting")||"ideal";
  if(!["ideal","fixtures"].includes(lighting))throw new Error("未知照明预设");
  return {scene:params.get("scene"),variant:params.has("task")?
    params.get("task")+"."+(params.get("episode")||"0"):null,lighting,replay:params.get("replay")};
}
window.addEventListener("popstate",()=>{if(viewer&&state.catalog)void guard(()=>restoreContext(linkContext(new URL(location.href).searchParams)));});
void start().catch(error=>{$("loading").hidden=true;status(error.message,true);});
