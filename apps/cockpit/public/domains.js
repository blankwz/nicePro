import { $, api, state } from "./core.js";
import { renderProjects } from "./projects.js";

export function projectDomain(raw) {
  if (!raw || /\s/.test(raw)) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function domainKey(project) { return `${project.worker_name}|${project.custom_domain}`; }
export function resolvedDomain(project) {
  return projectDomain(project?.custom_domain) || projectDomain(state.projectDomains.get(project?.id)?.result?.primary?.url);
}
export function domainSource(project) {
  if (projectDomain(project.custom_domain)) return "项目填写";
  return { "cloudflare-custom": "Cloudflare 自定义域名", "workers-dev": "workers.dev 默认地址" }[state.projectDomains.get(project.id)?.result?.primary?.source] || "访问地址";
}
export function renderProjectDomain(project) {
  const link = $("#project-domain");
  const status = $("#project-domain-status");
  const domain = resolvedDomain(project);
  link.hidden = !domain;
  status.hidden = !project || !!domain;
  if (domain) {
    link.href = domain.href;
    link.textContent = `${domain.host} ↗`;
    link.title = `${domainSource(project)}：${domain.href}`;
  } else {
    link.removeAttribute("href");
    link.textContent = "";
    const result = state.projectDomains.get(project?.id)?.result;
    status.textContent = result ? result.warnings?.length ? "访问地址读取失败" : "未发现访问域名" : "正在查找访问域名…";
    status.title = result?.warnings?.join("；") || "可在项目编辑中填写，也可通过 Cloudflare 自动发现。";
  }
}
export function ensureProjectDomain(project) {
  const key = domainKey(project);
  if (state.projectDomains.get(project.id)?.key === key) return;
  const entry = { key, result: null };
  state.projectDomains.set(project.id, entry);
  api(`/api/projects/${encodeURIComponent(project.id)}/domains`).then((result) => {
    if (state.projectDomains.get(project.id) !== entry) return;
    entry.result = result;
    if (state.activeProject?.id === project.id) renderProjectDomain(project);
    renderProjects();
  }).catch((error) => {
    if (state.projectDomains.get(project.id) !== entry) return;
    entry.result = { domains: [], primary: null, warnings: [error.message] };
    if (state.activeProject?.id === project.id) renderProjectDomain(project);
    renderProjects();
  });
}
