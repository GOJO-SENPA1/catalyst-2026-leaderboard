/* Catalyst 2026 live code-time board client.
   SSE first (/api/stream), polling fallback every 10s (/api/leaderboard).
   Every dynamic value is escaped before it reaches innerHTML. */
(function () {
  "use strict";

  var POLL_MS = 10000;
  var state = {
    snapshot: null,
    tab: "individuals",
    team: "",
    editor: "",
    search: "",
    expanded: Object.create(null),
    eventSource: null,
    pollTimer: null,
    connected: false,
  };

  var $ = function (id) { return document.getElementById(id); };

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function num(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function editorClass(name) {
    var s = String(name || "");
    var h = 0;
    for (var i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return "e" + (h % 8);
  }

  function fmtDuration(seconds) {
    var s = Math.max(0, Math.round(num(seconds)));
    if (s === 0) return "0m";
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    if (h > 0) return h + "h " + String(m).padStart(2, "0") + "m";
    if (m > 0) return m + "m " + String(sec).padStart(2, "0") + "s";
    return sec + "s";
  }

  function initials(name) {
    var parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function tz() {
    return (state.snapshot && state.snapshot.event && state.snapshot.event.timezone) || "Asia/Kathmandu";
  }

  function fmtClock(date) {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: tz(), hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }).format(date);
    } catch (e) {
      return date.toTimeString().slice(0, 8);
    }
  }

  function fmtHm(date) {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: tz(), hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(date);
    } catch (e) {
      return date.toTimeString().slice(0, 5);
    }
  }

  function fmtEventDate(iso) {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: tz(), day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(new Date(iso));
    } catch (e) {
      return String(iso || "");
    }
  }

  function ageLabel(iso) {
    var t = Date.parse(iso);
    if (!Number.isFinite(t)) return "…";
    var diff = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diff < 5) return "just now";
    if (diff < 60) return diff + "s ago";
    if (diff < 3600) return Math.floor(diff / 60) + "m ago";
    return Math.floor(diff / 3600) + "h ago";
  }

  function editorChip(name) {
    if (!name) return "";
    return '<span class="editor-chip"><span class="swatch ' + editorClass(name) + '"></span>' + esc(name) + "</span>";
  }

  function shareBar(editors, total) {
    var list = Array.isArray(editors) ? editors.filter(function (e) { return num(e.seconds) > 0; }) : [];
    if (!list.length) return '<span class="muted">—</span>';
    var sum = list.reduce(function (a, e) { return a + num(e.seconds); }, 0) || num(total) || 1;
    var x = 0;
    var rects = "";
    list.forEach(function (e) {
      var w = (num(e.seconds) / sum) * 100;
      if (w <= 0) return;
      rects += '<rect class="' + editorClass(e.name) + '" x="' + x.toFixed(2) + '" y="0" width="' + w.toFixed(2) + '" height="14"></rect>';
      x += w;
    });
    var top = list[0];
    var lbl = top ? esc(top.name) + (list.length > 1 ? " +" + (list.length - 1) : "") : "";
    return '<div class="share-cell"><svg class="share-svg" viewBox="0 0 100 14" preserveAspectRatio="none" role="img" aria-label="Editor split">' +
      rects + '</svg><span class="share-label">' + lbl + "</span></div>";
  }

  function breakdown(editors, total) {
    var list = Array.isArray(editors) ? editors.filter(function (e) { return num(e.seconds) > 0; }) : [];
    if (!list.length) return '<span class="muted">No editor time in the event window yet.</span>';
    var sum = list.reduce(function (a, e) { return a + num(e.seconds); }, 0) || num(total) || 1;
    return '<div class="breakdown-list">' + list.map(function (e) {
      var pct = Math.round((num(e.seconds) / sum) * 100);
      return '<span class="bd-item"><span class="swatch ' + editorClass(e.name) + '"></span><b>' + esc(e.name) +
        "</b> " + esc(fmtDuration(e.seconds)) + " (" + pct + "%)</span>";
    }).join("") + "</div>";
  }

  function activeStatus(person) {
    if (person.active) {
      var bits = ['<span class="status-line active"><span class="live-dot"></span>now coding</span>'];
      if (person.current_editor) bits.push(editorChip(person.current_editor));
      if (person.language) bits.push('<span class="project-line">' + esc(person.language) + "</span>");
      if (person.project) bits.push('<span class="project-line">' + esc(person.project) + "</span>");
      return '<div class="now-cell">' + bits.join("") + "</div>";
    }
    var out = '<div class="now-cell"><span class="status-line"><span class="live-dot"></span>idle</span>';
    if (person.current_editor) out += editorChip(person.current_editor);
    return out + "</div>";
  }

  function filteredIndividuals() {
    var snap = state.snapshot;
    if (!snap) return [];
    var q = state.search.trim().toLowerCase();
    return (snap.individuals || []).filter(function (p) {
      if (state.team && (p.team || "") !== state.team) return false;
      if (state.editor) {
        var has = (p.editors || []).some(function (e) { return e.name === state.editor && num(e.seconds) > 0; });
        if (!has) return false;
      }
      if (q) {
        var hay = (String(p.name || "") + " " + String(p.team || "")).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function filteredTeams() {
    var snap = state.snapshot;
    if (!snap) return [];
    var q = state.search.trim().toLowerCase();
    return (snap.teams || []).filter(function (t) {
      if (state.team && t.name !== state.team) return false;
      if (state.editor) {
        var has = (t.editors || []).some(function (e) { return e.name === state.editor && num(e.seconds) > 0; });
        if (!has) return false;
      }
      if (q && String(t.name || "").toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  function renderIndividuals() {
    var rows = filteredIndividuals();
    var body = $("rows-individuals");
    if (!state.snapshot) {
      body.innerHTML = '<tr class="tr-empty"><td colspan="5">Loading the live board…</td></tr>';
      return;
    }
    if (!rows.length) {
      body.innerHTML = '<tr class="tr-empty"><td colspan="5">No participants match these filters yet. <a href="/auth/wakatime">Connect WakaTime →</a></td></tr>';
      return;
    }
    var html = "";
    rows.forEach(function (p) {
      var id = String(p.id || "");
      var open = Boolean(state.expanded[id]);
      var team = p.team ? '<div class="who-team">' + esc(p.team) + "</div>" : '<div class="who-team">No team yet</div>';
      html += '<tr class="person-row" data-person="' + esc(id) + '" tabindex="0" role="button" aria-expanded="' + (open ? "true" : "false") + '">' +
        '<td class="c-rank">' + esc(p.rank) + "</td>" +
        '<td><div class="who-cell"><span class="avatar">' + esc(initials(p.name)) + '</span><div class="who-text"><div class="who-name">' + esc(p.name) + "</div>" + team + "</div></div></td>" +
        '<td class="c-status">' + activeStatus(p) + "</td>" +
        '<td class="c-time"><span class="time-val ' + (num(p.seconds) <= 0 ? "zero" : "") + '">' + esc(fmtDuration(p.seconds)) + "</span></td>" +
        '<td class="c-share">' + shareBar(p.editors, p.seconds) + "</td></tr>";
      if (open) {
        html += '<tr class="breakdown-row"><td colspan="5">' + breakdown(p.editors, p.seconds) + "</td></tr>";
      }
    });
    body.innerHTML = html;
  }

  function renderTeams() {
    var rows = filteredTeams();
    var body = $("rows-teams");
    if (!state.snapshot) {
      body.innerHTML = '<tr class="tr-empty"><td colspan="7">Loading the live board…</td></tr>';
      return;
    }
    if (!rows.length) {
      body.innerHTML = '<tr class="tr-empty"><td colspan="7">No teams match these filters yet.</td></tr>';
      return;
    }
    var html = "";
    rows.forEach(function (t) {
      var top = t.top ? esc(t.top.name) + ' <span class="team-top">· ' + esc(fmtDuration(t.top.seconds)) + "</span>" : '<span class="muted">—</span>';
      html += "<tr>" +
        '<td class="c-rank">' + esc(t.rank) + "</td>" +
        '<td class="c-team">' + esc(t.name) + "</td>" +
        '<td class="c-time"><span class="time-val ' + (num(t.seconds) <= 0 ? "zero" : "") + '">' + esc(fmtDuration(t.seconds)) + "</span></td>" +
        '<td class="c-num">' + esc(t.member_count) + "</td>" +
        '<td class="c-num">' + esc(t.active_count) + "</td>" +
        "<td>" + top + "</td>" +
        '<td class="c-share">' + shareBar(t.editors, t.seconds) + "</td></tr>";
    });
    body.innerHTML = html;
  }

  function renderNowCoding() {
    var strip = $("now-strip");
    var snap = state.snapshot;
    if (!snap) return;
    var active = (snap.individuals || []).filter(function (p) { return p.active; });
    $("now-count").textContent = active.length + (active.length === 1 ? " active" : " active");
    if (!active.length) {
      strip.innerHTML = '<div class="empty-note">Nobody is coding right now.</div>';
      return;
    }
    strip.innerHTML = active.map(function (p) {
      var meta = '<span class="status-line active"><span class="live-dot"></span>coding</span>';
      if (p.current_editor) meta += editorChip(p.current_editor);
      if (p.language) meta += '<span class="editor-chip">' + esc(p.language) + "</span>";
      return '<div class="now-card"><div class="n">' + esc(p.name) + '</div><div class="t">' +
        esc(p.team || "No team yet") + (p.project ? " · " + esc(p.project) : "") + '</div><div class="meta">' + meta + "</div></div>";
    }).join("");
  }

  function renderFilters() {
    var snap = state.snapshot;
    if (!snap) return;
    var teamSel = $("filter-team");
    var editorSel = $("filter-editor");
    var teams = [];
    (snap.teams || []).forEach(function (t) { if (t.name && teams.indexOf(t.name) === -1) teams.push(t.name); });
    (snap.individuals || []).forEach(function (p) {
      if (p.team && teams.indexOf(p.team) === -1) teams.push(p.team);
    });
    teams.sort(function (a, b) { return a.localeCompare(b, "en"); });
    var editors = [];
    (snap.individuals || []).forEach(function (p) {
      (p.editors || []).forEach(function (e) { if (e.name && editors.indexOf(e.name) === -1) editors.push(e.name); });
    });
    editors.sort(function (a, b) { return a.localeCompare(b, "en"); });

    teamSel.innerHTML = '<option value="">All teams</option>' + teams.map(function (name) {
      return '<option value="' + esc(name) + '"' + (state.team === name ? " selected" : "") + ">" + esc(name) + "</option>";
    }).join("");
    editorSel.innerHTML = '<option value="">All editors</option>' + editors.map(function (name) {
      return '<option value="' + esc(name) + '"' + (state.editor === name ? " selected" : "") + ">" + esc(name) + "</option>";
    }).join("");
  }

  function renderMeta() {
    var snap = state.snapshot;
    if (!snap) return;
    if (snap.event) {
      $("event-line").textContent = snap.event.name + " · " + fmtEventDate(snap.event.window_start) + " → " + fmtEventDate(snap.event.window_end) + " (NPT)";
    }
  }

  function render() {
    renderMeta();
    renderFilters();
    renderNowCoding();
    renderIndividuals();
    renderTeams();
    updateAge();
  }

  function updateAge() {
    var snap = state.snapshot;
    if (!snap) return;
    $("updated").textContent = ageLabel(snap.generated_at);
    var d = new Date(snap.generated_at);
    if (Number.isFinite(d.getTime())) $("updated-clock").textContent = fmtHm(d);
  }

  function setConnection(mode) {
    var el = $("conn-state");
    var dot = $("live-dot");
    el.classList.remove("live", "polling", "offline");
    if (mode === "live") {
      el.textContent = "live";
      el.classList.add("live");
      dot.classList.remove("off");
      state.connected = true;
    } else if (mode === "polling") {
      el.textContent = "polling · 10s";
      el.classList.add("polling");
      dot.classList.add("off");
      state.connected = false;
    } else {
      el.textContent = "offline · retrying";
      el.classList.add("offline");
      dot.classList.add("off");
      state.connected = false;
    }
  }

  function applySnapshot(snap) {
    if (!snap || !Array.isArray(snap.individuals)) return;
    state.snapshot = snap;
    render();
  }

  function pollOnce() {
    fetch("/api/leaderboard", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (snap) {
        applySnapshot(snap);
        if (!state.connected) setConnection("polling");
      })
      .catch(function () { setConnection("offline"); });
  }

  function startPolling() {
    if (state.pollTimer) return;
    pollOnce();
    state.pollTimer = setInterval(pollOnce, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function connectStream() {
    if (typeof EventSource === "undefined") {
      setConnection("polling");
      startPolling();
      return;
    }
    var es = new EventSource("/api/stream");
    state.eventSource = es;
    es.addEventListener("snapshot", function (ev) {
      try {
        applySnapshot(JSON.parse(ev.data));
        if (state.pollTimer) {
          stopPolling();
          setConnection("live");
        } else {
          setConnection("live");
        }
      } catch (e) {
        /* ignore malformed event */
      }
    });
    es.onopen = function () {
      setConnection("live");
      stopPolling();
    };
    es.onerror = function () {
      // EventSource retries by itself; poll in the meantime so the board stays fresh.
      if (state.connected || !state.pollTimer) {
        setConnection("polling");
        startPolling();
      }
    };
  }

  function bind() {
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (btn) {
      btn.addEventListener("click", function () {
        state.tab = btn.getAttribute("data-tab") || "individuals";
        Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
          var on = b === btn;
          b.classList.toggle("on", on);
          b.setAttribute("aria-selected", on ? "true" : "false");
        });
        $("panel-individuals").classList.toggle("hidden", state.tab !== "individuals");
        $("panel-teams").classList.toggle("hidden", state.tab !== "teams");
      });
    });
    $("filter-team").addEventListener("change", function (e) { state.team = e.target.value; renderIndividuals(); renderTeams(); });
    $("filter-editor").addEventListener("change", function (e) { state.editor = e.target.value; renderIndividuals(); renderTeams(); });
    $("filter-search").addEventListener("input", function (e) { state.search = e.target.value; renderIndividuals(); renderTeams(); });
    $("rows-individuals").addEventListener("click", function (ev) {
      var row = ev.target.closest ? ev.target.closest("tr.person-row") : null;
      if (!row) return;
      var id = row.getAttribute("data-person");
      if (state.expanded[id]) delete state.expanded[id];
      else state.expanded[id] = true;
      renderIndividuals();
    });
    $("rows-individuals").addEventListener("keydown", function (ev) {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      var row = ev.target.closest ? ev.target.closest("tr.person-row") : null;
      if (!row) return;
      ev.preventDefault();
      var id = row.getAttribute("data-person");
      if (state.expanded[id]) delete state.expanded[id];
      else state.expanded[id] = true;
      renderIndividuals();
    });
  }

  function tickClock() {
    $("clock").textContent = fmtClock(new Date());
    updateAge();
  }

  bind();
  setInterval(tickClock, 1000);
  tickClock();
  pollOnce();
  connectStream();
})();
