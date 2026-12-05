// --------------------------------------------------------------------------
// Periodic Site Visit Report — own state, own Supabase table
// (periodic_site_visits), own storage path, own submit/poll/approve/reject
// flow. Kept fully separate from the architectural form's script.js so
// nothing here can collide with its IDs or global state.
//
// Supports the same two-stage flow as Multiple Aspects: fill on-site and
// either Submit directly, or Save to Pending if some detail needs adding
// later back at the office; the office user can then resume that draft
// from the Pending submissions list (which reloads the whole form exactly
// as saved, including photos) and Submit from there.
// --------------------------------------------------------------------------

const PERIODIC_APPROVE_WEBHOOK_URL = 'https://studioinfinite.app.n8n.cloud/webhook/approve-periodic-report';
const PERIODIC_REJECT_WEBHOOK_URL  = 'https://studioinfinite.app.n8n.cloud/webhook/reject-periodic-report';

const PERIODIC_TABLE = 'periodic_site_visits';
const PERIODIC_FINAL_REPORT_BUCKET = 'site-visit-report'; // same bucket as architectural's generated PDFs
const PERIODIC_STORAGE_BUCKET = 'site-photos'; // reuses the same bucket, under a periodic/ prefix

let periodicPhotos = [];       // [{ type: 'new'|'existing', file?, name?, url?, dataUrl }]
let periodicCurrentVisitId = null;
let periodicCurrentDraftId = null;   // set when resuming a pending draft; null for a fresh submission
let periodicPollInterval = null;

// --------------------------------------------------------------------------
// Discipline checklist — OPTIONAL here (unlike Architectural, where it's
// compulsory). Own state + own modal (#perChecklistModal), completely
// separate from Architectural's checklistAnswers/#checklistModal in
// script.js (left untouched) — reuses the shared disciplineChecklists
// question bank defined there (script.js loads before this file).
// Never gates isPeriodicFormValid()/Submit — filling it, or not, is always
// fine.
// --------------------------------------------------------------------------
let periodicChecklistAnswers = {};
let currentPeriodicChecklistChip = null;

function togglePeriodicDisc(el) {
  const name = el.textContent.trim();
  if (disciplineChecklists[name]) {
    currentPeriodicChecklistChip = el;
    openPeriodicChecklist(name);
  } else {
    el.classList.toggle('active');
  }
  updatePeriodicSubmitState();
}

function openPeriodicChecklist(name) {
  const questions = disciplineChecklists[name];
  if (!questions) return;
  if (!periodicChecklistAnswers[name]) periodicChecklistAnswers[name] = {};
  document.getElementById('perChecklistTitle').textContent = name + ' — Checklist';
  const body = document.getElementById('perChecklistBody');
  body.innerHTML = questions.map((q, idx) => {
    if (!periodicChecklistAnswers[name][idx]) periodicChecklistAnswers[name][idx] = {};
    periodicChecklistAnswers[name][idx].question = q;
    const saved = periodicChecklistAnswers[name][idx] || {};
    return `
      <div class="check-item">
        <p class="check-q">${idx + 1}. ${q}</p>
        <div class="check-yn">
          <button class="yn-btn ${saved.answer === 'Yes' ? 'active-yes' : ''}" onclick="setPeriodicCheckAnswer('${name}', ${idx}, 'Yes', this)">Yes</button>
          <button class="yn-btn ${saved.answer === 'No' ? 'active-no' : ''}" onclick="setPeriodicCheckAnswer('${name}', ${idx}, 'No', this)">No</button>
        </div>
        <input type="text" class="check-remarks" placeholder="Remarks (optional)" value="${saved.remarks || ''}" oninput="setPeriodicCheckRemarks('${name}', ${idx}, this.value)">
      </div>
    `;
  }).join('');
  updatePeriodicChecklistDoneState();
  document.getElementById('perChecklistModal').classList.add('open');
}

function closePeriodicChecklist() {
  document.getElementById('perChecklistModal').classList.remove('open');
}

function setPeriodicCheckAnswer(name, idx, val, btn) {
  if (!periodicChecklistAnswers[name]) periodicChecklistAnswers[name] = {};
  if (!periodicChecklistAnswers[name][idx]) periodicChecklistAnswers[name][idx] = {};
  periodicChecklistAnswers[name][idx].answer = val;
  const row = btn.closest('.check-yn');
  row.querySelectorAll('.yn-btn').forEach(b => b.classList.remove('active-yes', 'active-no'));
  btn.classList.add(val === 'Yes' ? 'active-yes' : 'active-no');
  updatePeriodicChecklistDoneState();
}

function setPeriodicCheckRemarks(name, idx, val) {
  if (!periodicChecklistAnswers[name]) periodicChecklistAnswers[name] = {};
  if (!periodicChecklistAnswers[name][idx]) periodicChecklistAnswers[name][idx] = {};
  periodicChecklistAnswers[name][idx].remarks = val;
}

function updatePeriodicChecklistDoneState() {
  const btn = document.getElementById('perChecklistDoneBtn');
  if (!btn || !currentPeriodicChecklistChip) return;
  const name = currentPeriodicChecklistChip.textContent.trim();
  const answers = periodicChecklistAnswers[name] || {};
  const anyAnswered = Object.values(answers).some(a => a && a.answer);
  btn.disabled = !anyAnswered;
}

function completePeriodicChecklist() {
  if (currentPeriodicChecklistChip) {
    currentPeriodicChecklistChip.classList.add('completed');
  }
  closePeriodicChecklist();
  updatePeriodicSubmitState();
}

function removePeriodicChecklist() {
  if (currentPeriodicChecklistChip) {
    const name = currentPeriodicChecklistChip.textContent.trim();
    delete periodicChecklistAnswers[name];
    currentPeriodicChecklistChip.classList.remove('completed');
  }
  closePeriodicChecklist();
  updatePeriodicSubmitState();
}

// Restore periodicChecklistAnswers + chip UI state from a resumed draft's
// saved checklist_data. Scoped to #per-disc-wrap only.
function restorePeriodicChecklistAnswers(data) {
  periodicChecklistAnswers = data && typeof data === 'object' ? data : {};
  document.querySelectorAll('#per-disc-wrap .disc-chip').forEach(chip => {
    const name = chip.textContent.trim();
    const answers = periodicChecklistAnswers[name];
    const hasAnyAnswer = answers && Object.values(answers).some(a => a && a.answer);
    chip.classList.toggle('completed', !!hasAnyAnswer);
    chip.classList.remove('active');
  });
}

// --------------------------------------------------------------------------
// Photo capture (flat list — not grouped by observation)
// --------------------------------------------------------------------------
function triggerPeriodicPhoto() {
  document.getElementById('perPhotoSheet').classList.add('open');
}

function closePeriodicPhotoSheet() {
  document.getElementById('perPhotoSheet').classList.remove('open');
}

function choosePeriodicPhotoSource(source) {
  closePeriodicPhotoSheet();
  if (source === 'camera') {
    document.getElementById('per-file-input-camera').click();
  } else {
    document.getElementById('per-file-input-gallery').click();
  }
}

function handlePeriodicPhotoFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  files.forEach(file => {
    compressImage(file).then(compressedFile => {
      const reader = new FileReader();
      reader.onload = function (ev) {
        periodicPhotos.push({ type: 'new', file: compressedFile, name: compressedFile.name, dataUrl: ev.target.result });
        renderPeriodicPhotoGrid();
        updatePeriodicSubmitState();
      };
      reader.readAsDataURL(compressedFile);
    });
  });
}

function renderPeriodicPhotoGrid() {
  const grid = document.getElementById('per-photo-preview');
  if (!grid) return;
  grid.classList.add('captioned');
  // PIN COMMENTS DISABLED (Dec 2026): the pin-count badge used to sit right
  // after the <img> below as  ${pinCountBadge(p)}  — put it back there to restore.
  grid.innerHTML = periodicPhotos.map((p, idx) => `
    <div class="photo-cap-item">
      <div class="photo-thumb">
        <img src="${p.dataUrl}" alt="Site photo">
        <button class="thumb-clear" onclick="removePeriodicPhoto(${idx})">&#x2715;</button>
      </div>
      ${photoCaptionFieldHtml(p)}
    </div>
  `).join('');
  // Optional note under each photo — shared helper from script.js.
  bindPhotoCaptionInputs(grid, periodicPhotos);
  // PIN COMMENTS DISABLED (Dec 2026) — photo-tap opens the pin/comment
  // annotator. Turned off for Periodic in favour of the per-photo note.
  // To bring it back, uncomment these 3 lines (and the pinCountBadge
  // line in the template above).
  // Array.from(grid.querySelectorAll('.photo-thumb img')).forEach((img, idx) => {
  //   img.addEventListener('click', () => openPhotoAnnotator(periodicPhotos[idx]));
  // });
}

function removePeriodicPhoto(index) {
  periodicPhotos.splice(index, 1);
  renderPeriodicPhotoGrid();
  updatePeriodicSubmitState();
}

document.getElementById('per-file-input-camera').addEventListener('change', function (e) {
  handlePeriodicPhotoFiles(e.target.files);
  this.value = '';
});

document.getElementById('per-file-input-gallery').addEventListener('change', function (e) {
  handlePeriodicPhotoFiles(e.target.files);
  this.value = '';
});

// --------------------------------------------------------------------------
// Form validation
// --------------------------------------------------------------------------
const PERIODIC_REQUIRED_FIELDS = [
  'per-project-name', 'per-project-code', 'per-visit-date', 'per-visit-time', 'per-site-address',
  'per-project-architect', 'per-site-engineer', 'per-prepared-by', 'per-progress-notes'
];

function periodicGetVal(id) {
  const el = document.getElementById(id);
  return el ? el.value.trim() : '';
}

function isPeriodicFormValid() {
  for (const id of PERIODIC_REQUIRED_FIELDS) {
    if (!periodicGetVal(id)) return false;
  }
  return true;
}

// --------------------------------------------------------------------------
// hasAnyPeriodicPendingData — much looser than isPeriodicFormValid(): true
// the moment the person has entered ANYTHING at all (any single field, a
// photo, or the optional discipline checklist / client requirement). Used
// only to gate the "Save to Pending" button, so a barely-started visit can
// still be saved and resumed later — unlike Submit, which needs the full
// form to be valid.
// --------------------------------------------------------------------------
function hasAnyPeriodicPendingData() {
  const root = document.getElementById('tab-periodic');
  if (root) {
   const fields = root.querySelectorAll('input[type="text"], input[type="date"], input[type="time"], textarea');
    for (const el of fields) {
      if (el.value && el.value.trim()) return true;
    }
  }
  if (periodicPhotos.length > 0) return true;
  if (document.querySelectorAll('#per-disc-wrap .disc-chip.active, #per-disc-wrap .disc-chip.completed').length > 0) return true;
  return false;
}

function updatePeriodicSubmitState() {
  const btn = document.getElementById('per-submit-btn');
  const pendingBtn = document.getElementById('per-pending-btn');
  const hint = document.getElementById('per-submit-hint');
  if (!btn) return;
  const valid = isPeriodicFormValid();
  btn.disabled = !valid;
  if (pendingBtn) pendingBtn.disabled = !hasAnyPeriodicPendingData();
  if (hint) hint.classList.toggle('show', !valid);
}

PERIODIC_REQUIRED_FIELDS.forEach(id => {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener('input', updatePeriodicSubmitState);
    el.addEventListener('change', updatePeriodicSubmitState);
  }
});

// --------------------------------------------------------------------------
// Upload NEW photos only (existing ones already have a URL and pass
// through untouched) and return the full flat list of public URLs.
// --------------------------------------------------------------------------
async function uploadPeriodicPhotos() {
  const result = [];
  for (const p of periodicPhotos) {
    if (p.type === 'existing') {
      result.push({ url: p.url, pins: Array.isArray(p.pins) ? p.pins : [], caption: cleanPhotoCaption(p.caption) });
      continue;
    }
    const safeName = p.name.replace(/[^a-zA-Z0-9.\-_]/g, '_');
    const path = `periodic/${Date.now()}-${safeName}`;
    const { error } = await supabaseClient
      .storage
      .from(PERIODIC_STORAGE_BUCKET)
      .upload(path, p.file, { upsert: false });
    if (error) {
      console.error('Periodic photo upload failed:', error);
      throw new Error('Photo upload failed: ' + error.message);
    }
    const { data: publicUrlData } = supabaseClient
      .storage
      .from(PERIODIC_STORAGE_BUCKET)
      .getPublicUrl(path);
    result.push({ url: publicUrlData.publicUrl, pins: Array.isArray(p.pins) ? p.pins : [], caption: cleanPhotoCaption(p.caption) });
  }
  return result;
}

function buildPeriodicPayload(photoUrls, status) {
  return {
    project_name: periodicGetVal('per-project-name'),
    project_code: periodicGetVal('per-project-code'),
    site_address: periodicGetVal('per-site-address'),
   visit_date: periodicGetVal('per-visit-date') || null,
visit_time: periodicGetVal('per-visit-time'),
    project_pmc: periodicGetVal('per-project-pmc'),
    project_coordinator: periodicGetVal('per-project-coordinator'),
    project_architect: periodicGetVal('per-project-architect'),
    site_engineer: periodicGetVal('per-site-engineer'),
    prepared_by: periodicGetVal('per-prepared-by'),
    progress_notes: periodicGetVal('per-progress-notes'),
    pending_clarifications: periodicGetVal('per-pending-clarifications') || null,
    checklist_data: periodicChecklistAnswers,
    client_requirement: periodicGetVal('per-client-requirement') || null,
    photos: photoUrls,
    status: status || 'submitted'
  };
}

// --------------------------------------------------------------------------
// Save to Pending — insert (first save) or update (already-a-draft) with
// status 'pending'. Does NOT trigger the n8n automation (only a real
// Submit, transitioning status into 'submitted', does that).
// --------------------------------------------------------------------------
async function handlePeriodicSavePending() {
  const btn = document.getElementById('per-pending-btn');
  if (!btn) return;
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    if (!supabaseClient) throw new Error('Supabase client not initialized.');
    await ensureProjectInList(periodicGetVal('per-project-name'));

    const photoUrls = await uploadPeriodicPhotos();
    const payload = buildPeriodicPayload(photoUrls, 'pending');

    if (periodicCurrentDraftId) {
      const { error } = await supabaseClient
        .from(PERIODIC_TABLE)
        .update(payload)
        .eq('id', periodicCurrentDraftId);
      if (error) throw error;
    } else {
      const { data: inserted, error } = await supabaseClient
        .from(PERIODIC_TABLE)
        .insert([payload])
        .select('id');
      if (error) throw error;
      periodicCurrentDraftId = inserted[0].id;
    }

    alert('Saved. You can find this under "Pending submissions" to continue later.');
    btn.disabled = false;
    btn.textContent = originalText;
    loadPeriodicPendingList();

  } catch (err) {
    console.error('Save to pending failed:', err);
    alert('Could not save: ' + (err.message || 'Unknown error'));
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

// --------------------------------------------------------------------------
// Pending list (fetch + render + resume)
// --------------------------------------------------------------------------
async function loadPeriodicPendingList() {
  if (!supabaseClient) return;
  try {
    const { data, error } = await supabaseClient
      .from(PERIODIC_TABLE)
      .select('id, project_name, visit_date, created_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    if (error) throw error;

    const section = document.getElementById('per-pending-section');
    const list = document.getElementById('per-pending-list');
    if (!section || !list) return;

    if (!data || data.length === 0) {
      section.style.display = 'none';
      return;
    }

    section.style.display = 'block';
    list.innerHTML = data.map(row => `
      <div class="obs-card" style="cursor:pointer;" onclick="resumePeriodicDraft('${row.id}')">
        <div class="obs-card-hdr" style="border-bottom:none;">
          <span class="obs-num">
            <span class="obs-dot"></span>${row.project_name || 'Untitled'}
          </span>
          <span class="field-hint">${row.visit_date || ''}</span>
          <button class="obs-del" onclick="deletePeriodicDraft('${row.id}', event)">&#x2715; delete</button>
        </div>
      </div>
    `).join('');

  } catch (err) {
    console.error('Failed to load pending list:', err);
  }
}

// --------------------------------------------------------------------------
// extractPeriodicStoragePath — pulls the bucket-relative path out of a
// Supabase Storage public URL, e.g.
//   https://.../storage/v1/object/public/site-photos/periodic/foo.jpg
//   -> periodic/foo.jpg
// Used so a deleted pending draft's photos can be removed from Storage too.
// --------------------------------------------------------------------------
function extractPeriodicStoragePath(url) {
  if (!url) return null;
  const marker = `/object/public/${PERIODIC_STORAGE_BUCKET}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  return url.slice(idx + marker.length);
}

// --------------------------------------------------------------------------
// deletePeriodicDraft — deletes a pending draft's row AND its photos from
// Storage, directly from the pending-submissions list, without needing to
// resume it first. event.stopPropagation() keeps this from also triggering
// the card's own onclick (resumePeriodicDraft).
// --------------------------------------------------------------------------
async function deletePeriodicDraft(id, event) {
  if (event) event.stopPropagation();
  if (!confirm('Delete this saved draft and its photos? This cannot be undone.')) return;

  try {
    if (!supabaseClient) throw new Error('Supabase client not initialized.');

    const { data: row, error: fetchError } = await supabaseClient
      .from(PERIODIC_TABLE)
      .select('photos')
      .eq('id', id)
      .single();
    if (fetchError) throw fetchError;

     const photos = Array.isArray(row?.photos) ? row.photos : [];
    const paths = photos
      .map(p => (p && typeof p === 'object') ? p.url : p)
      .map(url => extractPeriodicStoragePath(url))
      .filter(Boolean);
    if (paths.length > 0) {
      const { error: removeError } = await supabaseClient.storage.from(PERIODIC_STORAGE_BUCKET).remove(paths);
      if (removeError) console.error('Failed to remove some photos:', removeError);
    }

    const { error: deleteError } = await supabaseClient.from(PERIODIC_TABLE).delete().eq('id', id);
    if (deleteError) throw deleteError;

    if (periodicCurrentDraftId === id) periodicCurrentDraftId = null;

    loadPeriodicPendingList();

  } catch (err) {
    console.error('Failed to delete periodic draft:', err);
    alert('Could not delete this draft: ' + (err.message || 'Unknown error'));
  }
}

async function resumePeriodicDraft(id) {
  try {
    const { data, error } = await supabaseClient
      .from(PERIODIC_TABLE)
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;

    periodicCurrentDraftId = id;

    document.getElementById('per-project-name').value = data.project_name || '';
    document.getElementById('per-project-code').value = data.project_code || '';
    document.getElementById('per-site-address').value = data.site_address || '';
    document.getElementById('per-visit-date').value = data.visit_date || '';
    document.getElementById('per-project-pmc').value = data.project_pmc || '';
    document.getElementById('per-project-coordinator').value = data.project_coordinator || '';
    document.getElementById('per-project-architect').value = data.project_architect || '';
    document.getElementById('per-site-engineer').value = data.site_engineer || '';
    document.getElementById('per-prepared-by').value = data.prepared_by || '';
    document.getElementById('per-progress-notes').value = data.progress_notes || '';
    document.getElementById('per-pending-clarifications').value = data.pending_clarifications || '';
    document.getElementById('per-client-requirement').value = data.client_requirement || '';

    restorePeriodicChecklistAnswers(data.checklist_data || {});

       periodicPhotos = Array.isArray(data.photos)
      ? data.photos.map(p => {
          const isObj = p && typeof p === 'object';
          const url = isObj ? p.url : p;
          const pins = isObj && Array.isArray(p.pins) ? p.pins : [];
          const caption = isObj && typeof p.caption === 'string' ? p.caption : '';
          return { type: 'existing', url, dataUrl: url, pins, caption };
        })
      : [];
    renderPeriodicPhotoGrid();

    updatePeriodicSubmitState();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    console.error('Failed to resume draft:', err);
    alert('Could not load this saved submission: ' + (err.message || 'Unknown error'));
  }
}

// --------------------------------------------------------------------------
// Submit flow
// --------------------------------------------------------------------------
function handlePeriodicSubmit() {
  document.getElementById('perConfirmModal').classList.add('open');
}

function closePeriodicConfirm() {
  document.getElementById('perConfirmModal').classList.remove('open');
}

async function confirmPeriodicSubmit() {
  closePeriodicConfirm();

  const btn = document.getElementById('per-submit-btn');
  const hint = document.getElementById('per-submit-hint');
  const originalBtnText = btn.textContent;

  btn.disabled = true;
  btn.textContent = 'Uploading photos & submitting...';
  if (hint) {
    hint.textContent = 'Please wait, do not close this page.';
    hint.classList.add('show');
  }

   try {
    if (!supabaseClient) throw new Error('Supabase client not initialized.');
    await ensureProjectInList(periodicGetVal('per-project-name'));

    const photoUrls = await uploadPeriodicPhotos();
    const payload = buildPeriodicPayload(photoUrls, 'submitted');

    let visitId;
    if (periodicCurrentDraftId) {
      const { error } = await supabaseClient
        .from(PERIODIC_TABLE)
        .update(payload)
        .eq('id', periodicCurrentDraftId);
      if (error) throw error;
      visitId = periodicCurrentDraftId;
    } else {
      const { data: inserted, error } = await supabaseClient
        .from(PERIODIC_TABLE)
        .insert([payload])
        .select('id');
      if (error) throw error;
      visitId = inserted[0].id;
    }

    periodicCurrentVisitId = visitId;
    startPeriodicReportWait();

  } catch (err) {
    console.error('Periodic submission failed:', err);
    alert('Submission failed: ' + (err.message || 'Unknown error') + '\nPlease check your connection and try again.');
    btn.disabled = false;
    btn.textContent = originalBtnText;
    if (hint) hint.textContent = 'Fill in all required fields to submit';
    updatePeriodicSubmitState();
  }
}

// --------------------------------------------------------------------------
// Report wait / preview / approve / reject
// --------------------------------------------------------------------------
function startPeriodicReportWait() {
  document.getElementById('perReportOverlay').classList.add('open');
  document.getElementById('perReportWaiting').style.display = 'flex';
  document.getElementById('perReportReady').style.display = 'none';

  let fakeProgress = 5;
  updatePeriodicProgressBar(fakeProgress);

  periodicPollInterval = setInterval(async () => {
    if (fakeProgress < 90) {
      fakeProgress += Math.random() * 6;
      updatePeriodicProgressBar(Math.min(fakeProgress, 90));
    }

    try {
      const { data, error } = await supabaseClient
        .from(PERIODIC_TABLE)
        .select('final_file_url, status')
        .eq('id', periodicCurrentVisitId)
        .single();

      if (error) throw error;

      if (data && data.final_file_url) {
        clearInterval(periodicPollInterval);
        updatePeriodicProgressBar(100);
        setTimeout(() => showPeriodicReportReady(data.final_file_url), 400);
      }
    } catch (err) {
      console.error('Periodic polling error:', err);
    }
  }, 3000);
}

function updatePeriodicProgressBar(pct) {
  const fill = document.getElementById('perProgressFill');
  const label = document.getElementById('perProgressPct');
  if (fill) fill.style.width = pct + '%';
  if (label) label.textContent = Math.round(pct) + '%';
}

// --------------------------------------------------------------------------
// showPeriodicReportReady — same iOS Safari fix as script.js: the preview
// container is made visible first, and the iframe's src is only set on the
// next paint (double requestAnimationFrame). Setting src in the same tick
// the container becomes visible makes iOS Safari's built-in PDF viewer
// freeze on page 1 with a stale/zero height. Also wires up the "open in a
// new tab" fallback link, which works on every platform as a guaranteed
// escape hatch.
// --------------------------------------------------------------------------
function showPeriodicReportReady(fileUrl) {
  document.getElementById('perReportWaiting').style.display = 'none';
  document.getElementById('perReportReady').style.display = 'flex';

  const link = document.getElementById('perReportOpenNewTab');
  if (link) {
    link.href = fileUrl;
    link.style.display = 'block';
  }

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.getElementById('perReportFrame').src = fileUrl;
    });
  });
}

async function handlePeriodicApprove() {
  const approveBtn = document.getElementById('perApproveBtn');
  const rejectBtn = document.getElementById('perRejectBtn');
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  approveBtn.textContent = 'Approving...';

  try {
    const resp = await fetch(PERIODIC_APPROVE_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: periodicCurrentVisitId })
    });
    if (!resp.ok) throw new Error('Approve request failed: ' + resp.status);

    alert('Report approved!');
    window.location.reload();

  } catch (err) {
    console.error('Periodic approve failed:', err);
    alert('Could not approve the report: ' + err.message);
    approveBtn.disabled = false;
    rejectBtn.disabled = false;
    approveBtn.textContent = 'Approve';
  }
}

async function handlePeriodicReject() {
  if (!confirm('This will permanently delete this submission and its photos. You will need to fill the form again. Continue?')) return;

  const approveBtn = document.getElementById('perApproveBtn');
  const rejectBtn = document.getElementById('perRejectBtn');
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  rejectBtn.textContent = 'Rejecting...';

  try {
    const resp = await fetch(PERIODIC_REJECT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: periodicCurrentVisitId })
    });
    if (!resp.ok) throw new Error('Reject request failed: ' + resp.status);

    alert('Submission rejected and removed. Please fill the form again.');
    window.location.reload();

  } catch (err) {
    console.error('Periodic reject failed:', err);
    alert('Could not reject the report: ' + err.message);
    approveBtn.disabled = false;
    rejectBtn.disabled = false;
    rejectBtn.textContent = 'Reject & Redo';
  }
}
// --------------------------------------------------------------------------
// handlePeriodicRedo — same pattern as the architectural form's handleRedo:
// resets this row back to 'pending' (clearing final_file_url), best-effort
// deletes the old generated PDF, then reloads the exact same data back into
// the form via resumePeriodicDraft() so the person can edit whatever was
// wrong and Submit again — updating this same row rather than creating a
// new one.
// --------------------------------------------------------------------------
async function handlePeriodicRedo() {
  if (!confirm('This will take you back to the form to make corrections. The current report will be discarded and you will need to submit again. Continue?')) return;

  const approveBtn = document.getElementById('perApproveBtn');
  const rejectBtn = document.getElementById('perRejectBtn');
  const redoBtn = document.getElementById('perRedoBtn');
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  redoBtn.disabled = true;
  redoBtn.textContent = 'Preparing...';

  try {
    if (!supabaseClient) throw new Error('Supabase client not initialized.');

    const { error: updateError } = await supabaseClient
      .from(PERIODIC_TABLE)
      .update({ status: 'pending', final_file_url: null })
      .eq('id', periodicCurrentVisitId);
    if (updateError) throw updateError;

    try {
      await supabaseClient.storage.from(PERIODIC_FINAL_REPORT_BUCKET).remove([`${periodicCurrentVisitId}.pdf`]);
    } catch (e) {
      console.error('Could not remove old periodic report PDF (continuing anyway):', e);
    }

    document.getElementById('perReportOverlay').classList.remove('open');
    document.getElementById('perReportReady').style.display = 'none';
    document.getElementById('perReportWaiting').style.display = 'flex';

    const redoneId = periodicCurrentVisitId;
    periodicCurrentVisitId = null;

    await resumePeriodicDraft(redoneId);

    const submitBtn = document.getElementById('per-submit-btn');
    const pendingBtn = document.getElementById('per-pending-btn');
    if (submitBtn) submitBtn.textContent = 'Submit';
    if (pendingBtn) pendingBtn.textContent = 'Save to Pending';
    updatePeriodicSubmitState();

    approveBtn.disabled = false;
    rejectBtn.disabled = false;
    redoBtn.disabled = false;
    redoBtn.textContent = 'Redo';

  } catch (err) {
    console.error('Periodic redo failed:', err);
    alert('Could not prepare this report for editing: ' + (err.message || 'Unknown error'));
    approveBtn.disabled = false;
    rejectBtn.disabled = false;
    redoBtn.disabled = false;
    redoBtn.textContent = 'Redo';
  }
}
function periodicPrefillCurrentTime() {
  const el = document.getElementById('per-visit-time');
  if (el && !el.value) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    el.value = `${hh}:${mm}`;
  }
}

renderPeriodicPhotoGrid();
periodicPrefillCurrentTime();
updatePeriodicSubmitState();
loadPeriodicPendingList();
initProjectAutocomplete('per-project-name', 'per-project-name-list', {
  project_code: 'per-project-code',
  location: 'per-site-address',
  project_architect: 'per-project-architect',
  project_coordinator: ['per-prepared-by', 'per-project-coordinator']
});