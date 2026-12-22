(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  let pending = false;
  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function time(value) { return value ? new Date(value).toLocaleString() : 'Unknown'; }
  function card(finding) {
    const article = node('article', undefined, 'insight');
    const head = node('div', undefined, 'insight-heading');
    head.append(node('span', finding.confidence === 'observed' ? 'Observed signal' : 'Needs investigation',
      'badge ' + (finding.confidence === 'observed' ? 'attention' : 'unknown')),
    node('span', finding.category, 'muted'));
    article.append(head, node('h3', finding.title),
      node('p', finding.scope === 'host' ? (finding.runnerName || 'Local VM') + ' · Latest snapshot'
        : finding.runnerName + ' · ' + finding.count + ' event(s) in ' + finding.files + ' file(s)', 'muted'),
      node('p', finding.evidence), node('h4', 'Recommended action'), node('p', finding.action));
    if (finding.source) {
      article.append(node('p', 'Last recorded event: ' + time(finding.lastSeen) + ' · Historical, not necessarily active', 'muted'));
      const button = node('button', 'View archived evidence');
      button.type = 'button';
      button.addEventListener('click', () => document.dispatchEvent(new CustomEvent('diagnostic-source', { detail: finding.source })));
      article.append(button);
    }
    return article;
  }
  async function refresh() {
    if (pending) return;
    pending = true;
    $('insights-refresh').disabled = true;
    try {
      const response = await fetch('/api/diagnostics', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('Analysis unavailable');
      const data = await response.json();
      const coverage = data.coverage;
      const collection = coverage.collection || {};
      const last = Date.parse(collection.lastSuccessfulPollAt);
      const stale = !Number.isFinite(last) || Date.now() - last > 20000;
      $('insights-coverage').textContent = 'Archive: ' + coverage.scanned + ' of ' + coverage.total +
        ' most recent files scanned (maximum 12) · Collection ' + (collection.status || 'unknown') +
        (stale ? ' / completeness not current' : '') +
        (coverage.limited ? ' · ' + coverage.limited + ' limited captures' : '') +
        (coverage.missing ? ' · ' + coverage.missing + ' unavailable' : '') +
        (coverage.findingsTotal > data.findings.length ? ' · Showing latest ' + data.findings.length + ' archive findings' : '') +
        ' · Host observed: ' + time(data.observedAt);
      const findings = [...data.host, ...data.findings];
      $('insights-results').replaceChildren(...findings.map(card));
      $('insights-empty').hidden = findings.length > 0;
      $('insights-empty').textContent = 'No actionable signals found in the available sample. This does not establish healthy runners or successful jobs.';
    } catch {
      $('insights-coverage').textContent = 'Analysis unavailable. Try again or inspect archived diagnostics.';
      $('insights-results').replaceChildren();
      $('insights-empty').hidden = true;
    } finally { pending = false; $('insights-refresh').disabled = false; }
  }
  $('insights-refresh').addEventListener('click', refresh);
  $('refresh').addEventListener('click', refresh);
  $('auto').addEventListener('change', () => { if ($('auto').checked) void refresh(); });
  setInterval(() => { if ($('auto').checked) void refresh(); }, 15000);
  void refresh();
})();
