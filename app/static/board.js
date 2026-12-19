/* Public board: polls the board feed (Flask /api/board or static board.json)
   and re-renders without a page reload. Activity only: no scores, no flags,
   no member data. */
(function () {
  var cfg = window.CATALYST_BOARD || {api: "board.json", refresh: 15, bandLabels: []};
  var rowsEl = document.getElementById("rows");
  var updatedEl = document.getElementById("updated");
  var clockEl = document.getElementById("clock");
  var fillEl = document.getElementById("progressFill");
  var progressTextEl = document.getElementById("progressText");
  var statTeamsEl = document.getElementById("statTeams");
  var statCommitsEl = document.getElementById("statCommits");
  var statCpsEl = document.getElementById("statCps");
  var CP_LABELS = cfg.checkpointLabels || ["17:00", "23:00", "06:00", "09:00"];
  var lastSnapshot = {};
  var baseMs = null, baseAt = 0;
  var kathmandu = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kathmandu", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  var ktShort = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kathmandu", day: "numeric", month: "short",
    hour: "numeric", minute: "2-digit", hour12: true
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

  function fmtDur(ms) {
    var mins = Math.max(0, Math.round(ms / 60000));
    var h = Math.floor(mins / 60), m = mins % 60;
    return h ? h + "h " + m + "m" : m + "m";
  }

  function renderProgress(data) {
    if (!data || !data.event) return;
    var start = Date.parse(data.event.window_start), end = Date.parse(data.event.window_end);
    var now = Date.parse(data.generated_at || Date.now());
    if (isNaN(start) || isNaN(end)) return;
    var pct = 0, text = "";
    if (now < start) {
      text = "Starts " + ktShort.format(new Date(start));
    } else if (now >= end) {
      pct = 100;
      text = "Closed · final board";
    } else {
      pct = Math.max(0, Math.min(100, ((now - start) / (end - start)) * 100));
      text = fmtDur(now - start) + " in · " + fmtDur(end - now) + " left";
    }
    if (fillEl) fillEl.style.width = pct + "%";
    if (progressTextEl) progressTextEl.textContent = text;
  }

  function renderStats(data) {
    var teams = (data && data.teams) || [];
    var n = teams.length, commits = 0, hit = 0, possible = 0;
    for (var i = 0; i < n; i++) {
      var t = teams[i];
      commits += (t.commits_recent !== undefined ? t.commits_recent : (t.commits_last_hour || 0)) || 0;
      hit += t.checkpoints_hit || 0;
      possible += t.checkpoint_total || 0;
    }
    if (statTeamsEl) statTeamsEl.textContent = n ? String(n) : "–";
    if (statCommitsEl) statCommitsEl.textContent = n ? String(commits) : "–";
    if (statCpsEl) statCpsEl.textContent = n && possible ? hit + "/" + possible : "–";
  }

  function sparkSvg(spark) {
    if (!spark || !spark.length) return '<span class="dash">·</span>';
    var max = 0;
    for (var i = 0; i < spark.length; i++) if (spark[i] > max) max = spark[i];
    var bars = "";
    if (max > 0) {
      for (var j = 0; j < spark.length; j++) {
        var c = spark[j];
        if (!c) continue;
        var h = Math.max(1, Math.floor((c / max) * 18));
        bars += '<rect x="' + (j * 2) + '" y="' + (19 - h) + '" width="2" height="' + h + '"></rect>';
      }
    }
    return '<svg viewBox="0 0 96 20" width="144" height="30" preserveAspectRatio="none" aria-hidden="true">' +
           '<line x1="0" y1="19" x2="96" y2="19"></line>' + bars + '</svg>';
  }

  function cpDots(flags, total, hit) {
    var html = '<span class="dots">';
    for (var i = 0; i < total; i++) {
      html += '<i class="' + (flags && flags[i] ? "on" : "off") + '" title="' +
              esc(CP_LABELS[i] || "") + ' NPT"></i>';
    }
    html += '</span><span class="cpn">' + hit + '<small>/' + total + '</small></span>';
    return html;
  }

  function bandClass(band) {
    if (/^Top\s*\d+$/i.test(band)) return "band b1";
    var labels = cfg.bandLabels || [];
    var i = labels.indexOf(band);
    return "band b" + (i >= 0 ? i + 1 : 4);
  }

  function render(data) {
    if (data.generated_at) { baseMs = new Date(data.generated_at).getTime(); baseAt = Date.now(); }
    renderProgress(data);
    renderStats(data);
    var teams = data.teams || [];
    if (!teams.length) {
      rowsEl.innerHTML =
        '<tr class="empty"><td colspan="5"><div class="emptybox"><b>No commits yet.</b>' +
        '<span>Teams appear here when the first commits land after kickoff.</span></div></td></tr>';
    } else {
      var next = {};
      rowsEl.innerHTML = teams.map(function (t) {
        var n = t.commits_recent !== undefined ? t.commits_recent : (t.commits_last_hour || 0);
        var key = [n, t.checkpoints_hit, t.band].join("|");
        var changed = lastSnapshot[t.name] !== undefined && lastSnapshot[t.name] !== key;
        next[t.name] = key;
        var cls = [];
        if (changed) cls.push("updated-row");
        if (/^Top\s*\d+$/i.test(t.band)) cls.push("top");
        return (
          '<tr class="' + cls.join(" ") + '">' +
            '<td class="team">' + esc(t.name) + '</td>' +
            '<td class="spark">' + sparkSvg(t.spark) + '</td>' +
            '<td class="col-num commits' + (n ? "" : " zero") + '">' + n + '</td>' +
            '<td class="col-cp">' + cpDots(t.checkpoint_flags, t.checkpoint_total, t.checkpoints_hit) + '</td>' +
            '<td class="col-band"><span class="' + bandClass(t.band) + '">' + esc(t.band) + '</span></td>' +
          '</tr>'
        );
      }).join("");
      lastSnapshot = next;
    }
    if (updatedEl) updatedEl.textContent = kathmandu.format(new Date(data.generated_at || Date.now()));
  }

  function load() {
    fetch(cfg.api, {cache: "no-store"})
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(render)
      .catch(function () {
        if (!rowsEl.querySelector("tr:not(.empty)")) {
          rowsEl.innerHTML =
            '<tr class="empty"><td colspan="5"><div class="emptybox"><b>Board offline.</b>' +
            '<span>Retrying…</span></div></td></tr>';
        }
      });
  }

  tickClock();
  setInterval(tickClock, 1000);
  renderStats(null);
  load();
  setInterval(load, (cfg.refresh || 15) * 1000);
})();
