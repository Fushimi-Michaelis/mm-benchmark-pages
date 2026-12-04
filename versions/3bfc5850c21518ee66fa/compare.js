const STAGES = {
  ue: "UE5 定稿",
  usd: "组合 USD · Hydra Storm",
  runner: "正式 Runner 完整资产",
  web: "公开网页",
};
const VIEW_LABELS = {overview:"总览", top:"俯视", task:"任务区近景"};

function element(tag, text) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  return item;
}

function link(label, url) {
  const a = element("a", label);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

function pick(options, label, value) {
  const control = element("select");
  control.setAttribute("aria-label", label);
  for (const [key, text] of Object.entries(options)) {
    control.append(Object.assign(element("option",text), {value:key}));
  }
  if (value) control.value = value;
  return control;
}

export class StageComparison {
  constructor() {
    this.section = document.getElementById("ue-evidence");
    this.toggle = document.getElementById("ue-compare");
    this.content = document.getElementById("ue-evidence-links");
    this.toggle.addEventListener("click", () => {
      this.section.hidden = !this.section.hidden;
      this.toggle.setAttribute("aria-expanded", String(!this.section.hidden));
      if (!this.section.hidden) this.section.scrollIntoView({block:"nearest"});
    });
  }

  open(evidence, scene) {
    this.evidence = evidence;
    this.scene = scene;
    this.toggle.hidden = !evidence;
    if (!evidence) {
      this.section.hidden = true;
      this.content.replaceChildren();
      return;
    }
    if (Array.isArray(evidence)) {
      this.content.replaceChildren(...evidence.map(item => link(item.title,item.url)));
      return;
    }
    const views = Object.fromEntries(Object.keys(evidence.views).map(view => [view,VIEW_LABELS[view]||view]));
    const view = pick(views,"对比机位");
    const left = pick(STAGES,"左侧渲染阶段","ue");
    const right = pick(STAGES,"右侧渲染阶段","web");
    const mode = pick({four:"四栏", side:"两栏", slider:"滑动对比"},"对比布局","four");
    const range = Object.assign(element("input"),{type:"range",min:"0",max:"100",value:"50",hidden:true});
    range.setAttribute("aria-label","左右对比分界");
    const controls = element("div");
    controls.className = "compare-controls";
    controls.append(view,left,right,mode,range);
    const display = element("div");
    const captions = element("div");
    captions.className = "compare-captions";
    const files = element("p");
    if (evidence.inventory) files.append(link("下载资产映射与差异清单",evidence.inventory));
    if (evidence.checks) files.append(link("下载物理验收数据",evidence.checks));
    if (evidence.rights) files.append(link("查看图片授权与署名",evidence.rights));
    if (evidence.reset?.url) files.append(link("任务 reset · 公开简化机器人",evidence.reset.url));
    const note = element("p",evidence.note);
    note.className = "muted";
    const layer = (viewId, stage) => {
      const frame = evidence.views[viewId]?.[stage];
      const image = element("div");
      image.className = "compare-frame";
      const caption = element("p", `${scene} · ${VIEW_LABELS[viewId]} · ${STAGES[stage]}`);
      if (frame?.url) {
        const img = element("img");
        img.src = frame.url;
        img.alt = caption.textContent;
        img.width = 1280;
        img.height = 720;
        image.append(img);
        caption.append(document.createTextNode(` · ${frame.version}`), " ", link("原图",frame.url));
        if (frame.source) caption.append(element("small", `${frame.source} · ${frame.state}`));
      } else {
        image.append(element("p",frame?.reason||"此阶段待取证"));
      }
      return [image,caption];
    };
    const draw = () => {
      range.hidden = mode.value!=="slider";
      display.className = `compare-${mode.value}`;
      left.hidden = right.hidden = mode.value === "four";
      const stages = mode.value === "four" ? Object.keys(STAGES) : [left.value, right.value];
      const panels = stages.map(stage => layer(view.value, stage));
      if (mode.value === "four") {
        display.replaceChildren(...panels.map(([frame, caption]) => {
          const column = element("div");
          column.append(frame, caption);
          return column;
        }));
        captions.replaceChildren();
      } else {
        display.replaceChildren(...panels.map(([frame]) => frame));
        captions.replaceChildren(...panels.map(([, caption]) => caption));
      }
    };
    for (const control of [view,left,right,mode]) control.addEventListener("change",draw);
    range.addEventListener("input", () => display.style.setProperty("--compare-split",`${range.value}%`));
    this.content.replaceChildren(controls,display,captions,note,files);
    draw();
  }

  object(row, parent, panel) {
    if (!this.evidence || Array.isArray(this.evidence)) return;
    const actor = row.actor || row.ue_actor || parent?.actor;
    const item = this.evidence.objects?.[row.key] || this.evidence.objects?.[actor] || this.evidence.objects?.[parent?.key];
    const group = element("section");
    group.className = "asset-reference";
    group.append(element("h3","UE5 资产对照"));
    if (actor || item?.actor) group.append(element("p",actor || item.actor));
    group.append(element("p",row.substitution ? "简化预览 · 此网页资源使用替代几何或材质"
      : row.visual===false ? "碰撞或辅助部件"
      : "当前网页展示已发布的几何与材质"));
    if (item?.status) group.append(element("p",item.status));
    for (const asset of item?.assets || []) group.append(element("small", asset));
    if (item?.collisions?.length) {
      const details = element("details");
      details.append(element("summary", `碰撞归属 · ${item.collision_count || item.collisions.length} 个`));
      const names = element("ul");
      for (const shape of item.collisions) names.append(element("li", shape));
      details.append(names);
      group.append(details);
    }
    const shot = item?.ue || this.evidence.views.task?.ue;
    if (shot?.url) {
      const image = element("img");
      image.loading = "lazy";
      image.alt = item?.ue ? "UE5 资产近景" : "定稿 UE5 任务区近景";
      image.src = shot.url;
      group.append(image,link(image.alt,shot.url));
    }
    if (item?.runner?.url) group.append(link("完整 Runner 资产近景",item.runner.url));
    if (this.evidence.inventory) group.append(link("资产组件与碰撞映射",this.evidence.inventory));
    panel.append(group);
  }
}
