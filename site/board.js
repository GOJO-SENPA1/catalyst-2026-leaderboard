/* Public board: polls /api/board and re-renders the table without a reload. */
(function () {
  var cfg = window.CATALYST_BOARD || {api: "board.json", refresh: 15, bandLabels: ["Top 10", "11–25", "26–50", "51+"]};
  var rowsEl = document.getElementById("rows");
  var updatedEl = document.getElementById("updated");
  var clockEl = document.getElementById("clock");
  var lastSnapshot = {};
  var baseMs = null, baseAt = 0;
  var kathmandu = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kathmandu", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });

  function tickClock() {
    var ms = baseMs === null ? Date.now() : baseMs + (Date.now() - baseAt);
    if (clockEl) clockEl.textContent = kathmandu.format(new Date(ms)) + " NPT";
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c];
    });
  }

  function bandClass(band) {
    var labels = cfg.bandLabels || [];
    return band === labels[0] ? "band b1" : "band";
  }

  function render(data) {
    if (data.generated_at) { baseMs = new Date(data.generated_at).getTime(); baseAt = Date.now(); }
    var teams = data.teams || [];
    if (!teams.length) {
      rowsEl.innerHTML = '<tr class="empty"><td colspan="4">No teams yet. The board fills when the first commits land.</td></tr>';
    } else {
      var next = {};
      var html = teams.map(function (t) {
        var key = [t.commits_last_hour, t.checkpoints_hit, t.band].join("|");
        var changed = lastSnapshot[t.name] !== undefined && lastSnapshot[t.name] !== key;
        next[t.name] = key;
        return (
          '<tr class="' + (changed ? "updated-row" : "") + '">' +
            '<td class="team col-team">' + esc(t.name) + '</td>' +
            '<td class="col-num">' + t.commits_last_hour + '</td>' +
            '<td class="col-num">' + t.checkpoints_hit + '<small>/' + t.checkpoint_total + '</small></td>' +
            '<td class="col-band"><span class="' + bandClass(t.band) + '">' + esc(t.band) + '</span></td>' +
          '</tr>'
        );
      }).join("");
      rowsEl.innerHTML = html;
      lastSnapshot = next;
    }
    if (updatedEl) updatedEl.textContent = kathmandu.format(new Date(data.generated_at || Date.now()));
  }

  function load() {
    fetch(cfg.api, {cache: "no-store"})
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(render)
      .catch(function () {
        if (!rowsEl.querySelector("tr")) {
          rowsEl.innerHTML = '<tr class="empty"><td colspan="4">Board offline, retrying…</td></tr>';
        }
      });
  }

  tickClock();
  setInterval(tickClock, 1000);
  load();
  setInterval(load, (cfg.refresh || 15) * 1000);
})();
