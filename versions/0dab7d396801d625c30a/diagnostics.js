const box = document.getElementById("alignment");
const content = document.getElementById("alignment-content");

function node(tag, text) {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  return item;
}

function link(label, url) {
  const element = node("a", label);
  element.href = url;
  return element;
}

async function load(path) {
  const response = await fetch(path);
  return response.ok ? response.json() : null;
}

function position(value) {
  return value ? value.map(n => n.toFixed(4)).join(", ") : "—";
}

export async function alignment(scene, object, expanded) {
  try {
    const catalog = await load("./diagnostics/catalog.json");
    if (!catalog?.scenes[scene]) return;
    const dir = `./diagnostics/${scene}`;
    const [report, release, latest] = await Promise.all([
      load(`${dir}/report.json`), load("./release.json"), load("../../latest.json"),
    ]);
    if (!report) return;
    box.hidden = false;
    box.open = expanded;
    const heading = node("p", [
      release && `发布 ${release.id} · commit ${release.source_commit.slice(0,12)}${release.source_tree_dirty ? " + 工作树修改" : ""}`,
      `USD ${report.stage_sha256.slice(0,12)} · 后端 ${report.backend} · seed ${report.seed}`,
    ].filter(Boolean).join(" | "));
    const files = node("p");
    files.append(link("诊断 JSON", `${dir}/report.json`), link("坐标 CSV", `${dir}/objects.csv`),
      link("俯视锚点 PNG", `${dir}/top.png`), link("对照 PNG", `${dir}/stages.png`));
    if (latest?.before) {
      files.append(link("修复前网页", `../${latest.before}/?scene=${encodeURIComponent(scene)}`));
    }
    const views = node("p");
    for (const [label, layer] of [["视觉", "visual"], ["碰撞", "collision"], ["叠加", "overlay"]]) {
      views.append(link(label, `?scene=${scene}&diagnostic=1&view=task&layer=${layer}${object ? "&object="+encodeURIComponent(object) : ""}`));
    }
    const description = node("p", "坐标为右手系 Z 向上，单位米。公开版中授权未确认的网格代理不会绘为求解器碰撞外形。");
    const table = node("table");
    const header = node("tr");
    for (const label of ["对象 ID", "UE5 XYZ", "原始 USD XYZ", "求解器 XYZ", "UE5 → 求解器 Δm", "首次偏差"]) header.append(node("th",label));
    table.append(header);
    for (const row of report.objects) {
      const line = node("tr");
      if (row.id === object) line.classList.add("selected-diagnostic");
      const id = node("td");
      id.append(link(row.id,`?scene=${scene}&diagnostic=1&view=task&layer=overlay&object=${encodeURIComponent(row.id)}`));
      line.append(id);
      for (const value of [
        position(row.ue?.anchor_m), position(row.usd_raw?.anchor_m), position(row.runner_anchor_m),
        row.ue_to_runner_m?.toFixed(4) ?? "—", row.first_deviation ?? "—",
      ]) line.append(node("td",value));
      table.append(line);
    }
    const robot = report.robot;
    const robotNote = node("p", `底盘 reset ${position(robot.reset_before_step.xyz_m)} m，首次步进位移 ${robot.first_step_translation_m.toExponential(3)} m。USD 碰撞 API prim 数量 ${report.usd_collision_prims}。`);
    const probe = node("p", report.probe.first_contact_world_m
      ? `探针 ${report.probe.geom} 首次接触 ${position(report.probe.first_contact_world_m)} m。使用编译碰撞形状的独立夹具。`
      : `探针 ${report.probe.geom}，状态 ${report.probe.status}。`);
    const fixes = node("ul");
    for (const change of report.fixes || []) {
      const entry = node("li", `${change.object} · ${change.stage} · ${change.result} `);
      entry.append(node("code", change.file));
      fixes.append(entry);
    }
    content.replaceChildren(heading,files,views,description,table,robotNote,probe,fixes);
    return report.objects.find(row => row.id === object);
  } catch (error) {
    box.hidden = !expanded;
    content.textContent = `诊断数据读取失败。 ${error.message}`;
  }
}
