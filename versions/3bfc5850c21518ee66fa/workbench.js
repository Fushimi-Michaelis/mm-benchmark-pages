const get = id => document.getElementById(id);
const button = (text, action) => {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  node.onclick = action;
  return node;
};

const METRICS = {
  bedside_drawer_slide:["床头柜抽屉", "m"], desk_drawer_slide:["书桌抽屉", "m"],
  connecting_door_hinge:["连通门角度", "rad"], entrance_hinge:["卧室门角度", "rad"],
  cabinet_hinge:["橱柜门角度", "rad"], cart_free:["购物车位置", "m"], open_glass_free:["装液杯位置", "m"],
  inside_ml:["杯内", "mL"], outside_ml:["杯外", "mL"], spilled_ml:["累计洒出", "mL"], initial_ml:["初始装液", "mL"],
  cloth_min_z_m:["薄毯最低点", "m"], cloth_max_z_m:["薄毯最高点", "m"], cloth_contacts:["布料接触", ""],
  contacts:["接触数", ""],
};

const format = (value, unit) => {
  const num = x => Number(x).toFixed(unit === "mL" ? 1 : unit ? 3 : 0);
  return `${Array.isArray(value) ? value.map(num).join(" / ") : num(value)} ${unit}`;
};

export function stateMetrics(frame, node) {
  if (!frame?.metrics) return;
  const rows = Object.entries(frame.metrics).filter(([key]) => METRICS[key]).map(([key, value]) => {
    const [label, unit] = METRICS[key];
    const row = document.createElement("div");
    const name = Object.assign(document.createElement("span"), {textContent: label});
    const reading = Object.assign(document.createElement("output"), {textContent: format(value, unit)});
    row.append(name, reading);
    return row;
  });
  node.replaceChildren(...rows);
}

export class Workbench {
  constructor(viewer, appearance, notice) {
    this.viewer = viewer;
    this.appearance = appearance;
    this.notice = notice;
    this.pending = Promise.resolve();
    this.sequence = 0;
    this.manual = false;
    this.saved = {};
    this.fields = new Map();
    this.trace = [];
    get("live-manual").onclick = () => {
      this.manual = !this.manual;
      get("live-manual").setAttribute("aria-pressed", String(this.manual));
    };
    get("live-pause").onclick = () => this.dispatch(this.packet?.paused ? "resume" : "pause");
    get("live-step").onclick = () => this.dispatch("step");
    get("live-reset").onclick = () => this.dispatch("reset");
    get("live-repeat").onclick = () => this.lastDemo && this.startDemo(this.lastDemo);
    get("live-restore").onclick = () => this.dispatch("restore", {}, {parameters: true});
    get("live-try").onclick = () => {
      try { this.dispatch("trial", {values: this.changedValues()}, {parameters: true}); }
      catch (error) { this.notice(error.message,true); }
    };
    get("live-diff").onclick = () => this.showDiff();
    get("live-save").onclick = () => {
      const values = this.changedValues();
      this.dispatch("save", {values, revision:this.packet.physics.project_revision}, {parameters:true, saved:true});
    };
    get("live-provenance").onclick = () => {
      const a = document.createElement("a");
      const data = {model: this.model?.version, initial_sha256:this.packet?.initial_sha256,
        physics:this.packet?.physics, action:this.lastDemo, frames:this.trace};
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type:"application/json"}));
      a.href=url; a.download=`${this.model.variant.scene}-comparison.json`; a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    };
  }

  configure(capabilities) { this.capabilities = capabilities; }

  async send(payload) {
    const response = await fetch(new URL("./api/live", document.baseURI), {method:"POST",
      headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "实时操作失败");
    return result;
  }

  detach() {
    this.sequence++;
    clearTimeout(this.timer);
    const token = this.packet?.session;
    if (token) this.pending = this.pending.then(()=>this.send({action:"close", session:token})).catch(()=>{});
    this.packet=null; this.manual=false; this.lastDemo=null; this.baseline=null; this.trace=[];
    this.dragMetric=null;
    get("live-history").hidden=true;
    get("live-manual").setAttribute("aria-pressed", "false");
    get("live-panel").hidden = true;
  }

  attach(model, replay) {
    this.model = model;
    this.selecting = false;
    get("surface-control").hidden = !model.frame_format?.particle_count;
    get("physical-view").hidden = !model.runtime;
    get("live-panel").hidden = !this.capabilities?.runtime || !model.runtime || replay;
    get("live-transport").hidden = true;
    get("live-connect").hidden = false;
    get("live-connect").onclick = () => this.dispatch("open", {
      scene:model.variant.scene, variant:model.variant.id, version:model.version}, {parameters:true});
    if (!get("live-panel").hidden) get("live-connect").click();
  }

  dispatch(action, data={}, options={}) {
    const sequence = this.sequence;
    if (action !== "tick") clearTimeout(this.timer);
    this.pending = this.pending.then(async () => {
      if (sequence !== this.sequence || (action !== "open" && !this.packet)) return;
      const result = await this.send({action, session:this.packet?.session, ...data});
      if (sequence !== this.sequence) {
        if (action === "open") await this.send({action:"close", session:result.session});
        return;
      }
      if (action === "open" || action === "restore" || options.saved) {
        this.saved=Object.fromEntries(Object.entries(result.physics.parameters).map(([key,value])=>[key,value.value]));
      }
      this.accept(result, options.parameters);
      if (options.saved) this.notice("参数已写入项目配置。新场景版本正在构建。",false,4000);
    }).catch(error => {
      if (sequence === this.sequence) this.notice(error.message,true);
    });
    return this.pending;
  }

  accept(result, parameters) {
    this.packet=result;
    const bytes=Uint8Array.from(atob(result.pose), c=>c.charCodeAt(0));
    const values=new Float32Array(bytes.buffer);
    if (values.length !== result.meta.stride_floats) throw new Error("实时帧长度与模型不一致");
    this.viewer.replayPose(values,0,result.meta);
    this.viewer.showContacts(result.frame.contacts);
    get("live-transport").hidden=false;
    get("live-connect").hidden=true;
    get("stage-mode").textContent="实时仿真";
    get("live-pause").textContent=result.paused?"继续":"暂停";
    get("live-phase").textContent=`${result.frame.phase} · ${result.frame.time_s.toFixed(3)} s`;
    get("live-physics-version").textContent=`参数 ${result.physics.applied_revision.slice(0,10)}`;
    stateMetrics(result.frame,get("live-metrics"));
    if (this.lastDemo || this.dragMetric) {
      this.trace.push(result.frame);
      if (this.trace.length>800) this.trace.shift();
      this.drawCurve();
      if (this.lastDemo && result.paused && !result.demo && this.trace.length > 2) this.compare(result.frame.metrics);
    }
    if (parameters) this.populate(result.physics.parameters);
    if (!result.paused) this.timer=setTimeout(()=>this.dispatch("tick"),35);
  }

  populate(parameters) {
    get("live-demos").replaceChildren(...this.packet.controls.demos.map(demo=>button(demo.label,()=>this.startDemo(demo.id))));
    this.fields.clear();
    const rows=Object.entries(parameters).map(([key,row])=>{
      const label=Object.assign(document.createElement("label"), {textContent:`${row.label} · ${row.unit}`});
      const input=Object.assign(document.createElement("input"), {type:"number", min:row.minimum, max:row.maximum,
        step:"any", value:row.value});
      const suffix=Object.assign(document.createElement("small"), {textContent:`生效 ${row.value} · 重置后加载`});
      label.append(input,suffix);
      this.fields.set(key,input);
      return label;
    });
    get("live-params").replaceChildren(...rows);
    get("live-save").hidden=true;
    get("live-diff").hidden=!this.capabilities?.maintenance;
    get("live-difference").textContent="";
  }

  values() {
    return Object.fromEntries([...this.fields].map(([key,input])=>{
      if (!input.value || !input.checkValidity()) throw new Error("物理参数超出允许范围");
      return [key,Number(input.value)];
    }));
  }

  changedValues() {
    return Object.fromEntries(Object.entries(this.values()).filter(([key,value])=>value!==this.saved[key]));
  }

  showDiff() {
    const changes=Object.entries(this.changedValues());
    const canSave=changes.length && changes.every(([key,value])=>this.packet.physics.parameters[key].value===value);
    get("live-difference").textContent=changes.map(([key,value])=>{
      const schema=this.packet.physics.parameters[key];
      return `${schema.label}  ${this.saved[key]} ⇢ ${value} ${schema.unit}`;
    }).join("\n") || "与已保存配置一致";
    get("live-save").hidden=!canSave;
  }

  startDemo(key) {
    if (key!==this.lastDemo) this.baseline=null;
    this.lastDemo=key; this.trace=[];
    this.dragMetric=null;
    get("live-repeat").disabled=false;
    if (key==="blanket" || key==="door" || key==="drawer") this.appearance("physical", true);
    if (key==="blanket" || key==="door" || key==="drawer" || key==="carry" || key==="tip" || key==="brake" || key==="cart") {
      const id={blanket:"flex:blanket",door:"body:connecting_door",drawer:"body:bedside_drawer",cart:"body:shopping_cart"}[key]||"body:open_glass";
      this.viewer.focus(id, {distance:key==="blanket"?2.2:key==="door"?2.8:key==="cart"?2.7:.9});
    }
    this.dispatch("demo", {id:key});
  }

  compare(metrics) {
    if (!this.baseline) {
      this.baseline={metrics, revision:this.packet.physics.applied_revision};
      get("live-compare").textContent="已记录第一次结果。改参数后可用相同条件复测。";
      return;
    }
    const keys=["bedside_drawer_slide","connecting_door_hinge","spilled_ml","cloth_min_z_m"];
    get("live-compare").textContent=keys.filter(key=>key in metrics&&key in this.baseline.metrics).map(key=>{
      const [label,unit]=METRICS[key];
      return `${label}  ${format(this.baseline.metrics[key],unit)} ⇢ ${format(metrics[key],unit)}`;
    }).join("\n");
  }

  drawCurve() {
    const key=this.dragMetric||({drawer:"bedside_drawer_slide",door:"connecting_door_hinge",blanket:"cloth_max_z_m",
      carry:"inside_ml",brake:"inside_ml",tip:"spilled_ml",cart:"cart_free"})[this.lastDemo];
    const points=this.trace.map(frame=>[frame.time_s,frame.metrics[key]]).filter(([,value])=>value!==undefined);
    if(points.length<2 || !METRICS[key]) return;
    const [name,unit]=METRICS[key];
    const origin=points[0][1];
    const values=points.map(([,value])=>Array.isArray(value)?Math.hypot(...value.map((n,i)=>n-origin[i])):value);
    const canvas=get("live-curve"), ctx=canvas.getContext("2d");
    const lo=Math.min(...values), hi=Math.max(...values), dt=Math.max(.001, points.at(-1)[0]-points[0][0]);
    get("live-history").hidden=false;
    get("live-history-label").textContent=`${name} · ${format(lo,unit)}–${format(hi,unit)} · ${dt.toFixed(3)} s`;
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.beginPath();
    points.forEach(([t],i)=>{
      const x=5+(canvas.width-10)*(t-points[0][0])/dt;
      const y=canvas.height-6-(canvas.height-12)*(values[i]-lo)/Math.max(hi-lo,.001);
      if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
    });
    ctx.strokeStyle="#22775d";ctx.lineWidth=2.5;ctx.stroke();
  }

  get draggingEnabled() { return this.manual && Boolean(this.packet); }

  beginDrag(row, point) {
    const body=this.model.bodies[row.body];
    const id=row.key.startsWith("flex:")?row.key:body?.key;
    const target=this.packet?.controls.objects.find(item=>item.id===id);
    if (!target) return false;
    this.lastDemo=null;
    this.trace=[];
    this.dragMetric=target.joint||"cloth_max_z_m";
    this.dispatch("drag_start",{id,point});
    return true;
  }

  drag(point) {
    if (this.dragWaiting) { this.queuedPoint=point; return; }
    this.dragWaiting=true;
    this.dispatch("drag_move",{point}).finally(()=>{
      this.dragWaiting=false;
      const next=this.queuedPoint; this.queuedPoint=null;
      if (next) this.drag(next);
    });
  }

  release() { this.queuedPoint=null; this.dispatch("release"); }
}
