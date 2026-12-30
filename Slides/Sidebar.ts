/* global google, $ */

/// <reference types="jquery" />
/// <reference path="../types/slides-types/index.d.ts" />
/// <reference path="../types/common-types/index.d.ts" />
/// <reference lib="dom" />

interface MathJaxApi {
  tex2svgPromise(equation: string, options: { display: boolean, em: number }): Promise<Element>;
  svgStylesheet(): Element;
}

interface Window {
  MathJax: MathJaxApi;
}

declare const MathJax: MathJaxApi;


// REASON: mirrors the Docs sidebar's client-error reporting so MathJax failures in
// Slides reach Cloud Logging with the offending equation; without it they vanished
// in the sandboxed iframe. Deduped per session to keep error-path ingestion tiny.
const reportedMathJaxErrors = new Set<string>();
function reportMathJaxClientError(context: string, error: unknown, extra: Record<string, unknown> = {}) {
  const message = error instanceof Error ? error.message : String(error);
  const dedupeKey = `${context}:${message}`;
  if (reportedMathJaxErrors.has(dedupeKey)) {
    return;
  }
  reportedMathJaxErrors.add(dedupeKey);
  const payload = {
    context,
    error: { message, stack: error instanceof Error ? error.stack || "" : "" },
    extra,
    href: window.location.href,
    userAgent: navigator.userAgent,
    timestamp: new Date().toISOString(),
  };
  (google.script.run as any)
    .withFailureHandler((logError: unknown) => console.error("Failed to report MathJax client error.", logError))
    .logMathJaxClientError(JSON.stringify(payload));
}

interface SlidesClientRenderOptions {
  supportsRasterScale?: boolean;
  rasterScale?: number;
  size: number;
  inline: boolean;
  r: number;
  g: number;
  b: number;
  bgR?: number;
  bgG?: number;
  bgB?: number;
  delim: AutoLatexCommon.Delimiter;
  equation: string;
  equationLinkEncoded: string;
  slideId: string;
  pageElementId: string;
  tableRow?: number;
  tableColumn?: number;
  rangeStart: number;
  rangeEnd: number;
  sourceText?: string;
  fontFamily?: string;
  glyphWidths?: { [ch: string]: number };
}

interface SlidesClientEquationRenderResult {
  lastStatus: SlidesClientRenderStatus;
  successCount: number;
  clientEquations?: SlidesClientRenderOptions[];
  placedIndexes?: number[];
  changedCount?: number;
}

const enum SlidesClientRenderStatus {
  AllRenderersFailed,
  ClientRender,
  NoPresentation,
  Success,
  // REASON: Must mirror Code.ts SlidesEquationRenderStatus exactly. const enums get
  // inlined as numbers per file at compile time, so the order here has to match the
  // server-side definition or values arriving via google.script.run will be misread.
  AuthorizationFailed,
}

function isSlidesEquationRenderResult(value: unknown): value is SlidesClientEquationRenderResult {
  return typeof value === "object" && value !== null && "lastStatus" in value;
}

function makeSlidesRenderStatusText(renderCount: number) {
  if (renderCount == 0)
    return "Status: No equations rendered";
  else if (renderCount == 1)
    return "Status: 1 equation rendered";
  return `Status: ${renderCount} equations rendered`;
}

// Shared MathJax machinery (mapWithConcurrency, blobToB64, MATHJAX_CONCURRENCY_LIMIT,
// renderEquationPngWithMathJax) is implemented in ../SidebarMathJaxShared.ts and
// injected ahead of this file by BuildSidebarJS.js.
declare const MATHJAX_CONCURRENCY_LIMIT: number;
declare function mapWithConcurrency<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]>;
declare function blobToB64(blob: Blob): Promise<string>;
declare function renderEquationPngWithMathJax(
  renderOptions: { equation: string; inline: boolean; size: number; r: number; g: number; b: number; bgR?: number; bgG?: number; bgB?: number },
  reportError?: (context: string, error: unknown, extra?: Record<string, unknown>) => void
): Promise<Blob>;

// REASON: measure real per-glyph advance widths for a font via Canvas measureText, so the server
// can position equation images exactly for ANY font instead of assuming Arial. Measured at a large
// reference size and normalized to em. Google Fonts are loaded on demand (system fonts already
// resolve). Falls back silently to the server's Arial table if a font can't be measured.
const GLYPH_MEASURE_REF_PX = 200;
const glyphMeasureCanvas = document.createElement("canvas");
const glyphMeasureCtx = glyphMeasureCanvas.getContext("2d");
const fontLoadPromises: { [family: string]: Promise<void> } = {};
const glyphTableCache: { [family: string]: { [ch: string]: number } } = {};

function ensureFontLoaded(family: string): Promise<void> {
  if (fontLoadPromises[family]) return fontLoadPromises[family];
  fontLoadPromises[family] = (async () => {
    try {
      await new Promise<void>(resolve => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "https://fonts.googleapis.com/css2?family=" + encodeURIComponent(family) + ":wght@400;700&display=swap";
        link.onload = () => resolve();
        link.onerror = () => resolve(); // not a Google Font (system font) — measure the browser's copy
        document.head.appendChild(link);
      });
      const fonts = (document as unknown as { fonts?: { load(f: string): Promise<unknown> } }).fonts;
      if (fonts && fonts.load) {
        await fonts.load('400 20px "' + family + '"').catch(() => undefined);
      }
    } catch (e) {
      // fall back to whatever the browser already has
    }
  })();
  return fontLoadPromises[family];
}

async function measureGlyphTable(family: string): Promise<{ [ch: string]: number }> {
  if (glyphTableCache[family]) return glyphTableCache[family];
  await ensureFontLoaded(family);
  const table: { [ch: string]: number } = {};
  if (glyphMeasureCtx) {
    glyphMeasureCtx.font = GLYPH_MEASURE_REF_PX + 'px "' + family + '", sans-serif';
    for (let code = 32; code <= 126; code++) {
      const ch = String.fromCharCode(code);
      table[ch] = glyphMeasureCtx.measureText(ch).width / GLYPH_MEASURE_REF_PX;
    }
  }
  glyphTableCache[family] = table;
  return table;
}

async function attachGlyphTables(equations: SlidesClientRenderOptions[]): Promise<void> {
  const families: { [f: string]: boolean } = {};
  for (const eq of equations) {
    if (eq.fontFamily) families[eq.fontFamily] = true;
  }
  const tables: { [f: string]: { [ch: string]: number } } = {};
  for (const family of Object.keys(families)) {
    try {
      tables[family] = await measureGlyphTable(family);
    } catch (e) {
      // leave unset -> server uses its Arial fallback for this font
    }
  }
  for (const eq of equations) {
    if (eq.fontFamily && tables[eq.fontFamily]) {
      eq.glyphWidths = tables[eq.fontFamily];
    }
  }
}

// REASON: waits before rescanning when a scan returned equations this click already placed, or
// placement found the slide had changed. Bounded so a slide that never settles cannot loop.
const STALE_RESCAN_DELAYS_MS = [1000, 2000, 4000];

function getPlacedEquationKey(eq: SlidesClientRenderOptions) {
  return JSON.stringify([eq.slideId, eq.pageElementId, eq.tableRow ?? null, eq.tableColumn ?? null,
    eq.rangeStart, eq.delim[6], eq.equation]);
}

async function renderMathJaxEquation(renderOptions: SlidesClientRenderOptions) {
  return renderEquationPngWithMathJax(renderOptions, reportMathJaxClientError);
}

/**
 * On document load, assign click handlers to each button. Added document.ready.
 */

$('document').ready(function(){
  $(function() {
      google.script.run.withSuccessHandler(loadPreferences)
          .withFailureHandler(showError).getPrefs();
      $('#insert-text').click(insertText);
      $('#edit-text').click(editText);
      $('#undo-all').click(undoAll);
      $('#renderList').click(showRenderDropdown);
      $('#size').change(function(){
        if ($('#size :selected').val() === 'custom') {
          $('#custom-size').show();
        } else {
          $('#custom-size').hide();
        }
      });
  });
});
function showRenderDropdown() {
  $('#renderList').toggleClass('show');
}

function runDotAnimation() {
  return setInterval(function() {
    if ($("#loading").html().length >= 18) 
      $("#loading").html("Status: Loading");
    else
      $("#loading").html($("#loading").text()+'.');
  }, 300);
}

function getCurrentSettings() {
  let sizeRaw = $('#size :selected').val() as string;
  if (sizeRaw === 'custom') {
    sizeRaw = ($('#custom-size').val() as string) || '';
  }
  const delimiter = $('#delimit :selected').val() as string;
  const renderer = $('#renderer :selected').val() as string;
  return {sizeRaw, delimiter, renderer};
}

//$('donate_button').on("click",function(e){e.preventDefault;}); // for paypal to disable sidebar disappearing

// Close the dropdown menu if the user clicks outside of it
window.onclick = function(event) {
  if (!event.target.matches('.dropbtn')) {
    document.querySelectorAll(".dropdown-content.show").forEach(openDropdown => openDropdown.classList.remove('show'));
  }
}
$("#advanced").click(function(event){//.live({click:
  event.preventDefault();
  $("#divDelimiters").attr("style", function(i, origValue){
    if(origValue == "display: block;"){
      $("#advanced").text("Show Advanced Settings");
      return "display: none;";
    }
    else{
      $("#advanced").text("Hide Advanced Settings");
      return "display: block;";
    }
  });
});

function loadPreferences(choicePrefs: {size: string, delim: string, renderer: string}) {
  $('#insert-text').prop("disabled", true);
  $('#edit-text').prop("disabled", true);
  $('#undo-all').prop("disabled", true);
  const savedSize = choicePrefs.size;
  if (savedSize && !isNaN(parseInt(savedSize))) {
    $('#size').val('custom');
    $('#custom-size').val(savedSize).show();
  } else {
    $('#size').val(["smart", "inline", "med", "low"].includes(savedSize) ? savedSize : "smart");
    $('#custom-size').hide();
  }
  // REASON: jQuery's val() blanks a <select> when no option matches. Nothing is saved before
  // the first render, so fall back to the defaults instead of clearing the box.
  const knownDelimiters = $('#delimit option').toArray().map(option => (option as HTMLOptionElement).value);
  $('#delimit').val(knownDelimiters.includes(choicePrefs.delim) ? choicePrefs.delim : "$$");
  // REASON: Older users may have Codecogs saved from when it was the practical default.
  // Common.getPrefs moves those to Automatic once so Codecogs outages don't keep affecting
  // them; a Codecogs value that still arrives here was picked by the user, so keep it.
  // Sciweavers is different: it shut down its image endpoint, the option no longer exists in
  // the selector, and leaving the saved value here would show an empty renderer box and send
  // a dead choice back to the server.
  const savedRenderer = ["auto", "codecogs", "mathjax", "texrendr"].includes(choicePrefs.renderer) ? choicePrefs.renderer : "auto";
  $('#renderer').val(savedRenderer);
  $('#insert-text').prop("disabled", false);
  $('#edit-text').prop("disabled", false);
  $('#undo-all').prop("disabled", false);
}
  
function insertText(){ 
  // console.log("TEST insertText");
  this.disabled = true;
  $('#error').remove();
  $("#loading").html("Status: Loading");
  const runDots = runDotAnimation();
  const {sizeRaw, delimiter, renderer} = getCurrentSettings();
  let mathJaxRenderedCount = 0;
  // REASON: we rescan after every batch to pick up edits made while rendering, but a rescan can
  // read an old copy of the slide and return an equation that was just replaced. Rendering it
  // again put two images on the slide (user report, 2026-12). The server cannot detect this,
  // because its placement call may read the same old copy, so this click remembers what it placed.
  const placedEquationKeys = new Set<string>();
  let staleRescans = 0;
  let carriedChangedCount = 0; // changes seen in a batch whose MathJax failures still need the server fallback

  const finishNumericRender = function(returnSuccess: number, element: HTMLButtonElement) {
    $("#loading").html('');
    clearInterval(runDots);
    element.disabled = false;
    console.log(returnSuccess);
    let flag = 0;
    let renderCount = 1;
    if(returnSuccess < -1){
      flag = -2;
      renderCount = -2 - returnSuccess;
    }
    else if(returnSuccess == -1){
      flag = -1;
      renderCount = 0;
    }
    else{
      flag = 0;
      renderCount = returnSuccess;
    }
    if(flag == -1)
      showError("Sorry, the script has conflicting authorizations. Try signing out of other active Gsuite accounts.", "Status: " + renderCount +  " equations replaced");
    else if(flag == -2 && renderCount > 0)
      showError("Sorry, the equation is too long or another problem occurred.", "Status: " + renderCount +  " equations replaced");
    else if(flag == -2 && renderCount == 0)
      showError("Sorry, the renderers are down, an equation is too long, or an equation is misformed.", "Status: " + renderCount +  " equations replaced");
    else if(flag == 0 && renderCount == 0)
      $("#loading").html("Status: " + "No"          + " equations rendered");
    else if(flag == 0 && renderCount == 1)
      $("#loading").html("Status: " + renderCount + " equation rendered" );
    else
      $("#loading").html("Status: " + renderCount + " equations rendered");
  };

  const finishMathJaxRender = function(result: SlidesClientEquationRenderResult, element: HTMLButtonElement) {
    $("#loading").html('');
    clearInterval(runDots);
    element.disabled = false;

    const statusText = makeSlidesRenderStatusText(mathJaxRenderedCount);
    if (result.lastStatus === SlidesClientRenderStatus.NoPresentation)
      showError("Sorry, the script has conflicting authorizations. Try signing out of other active Gsuite accounts.", statusText);
    else if (result.lastStatus === SlidesClientRenderStatus.AuthorizationFailed)
      showError("<strong>Auto-LaTeX is missing permission to call external renderers.</strong> Try uninstalling and reinstalling the add-on, then click 'Select all' on the permissions screen. The equation may be valid; Google has not granted the add-on external request access yet.", statusText);
    else if (result.lastStatus === SlidesClientRenderStatus.AllRenderersFailed && mathJaxRenderedCount > 0)
      showError("Sorry, the equation is too long or another problem occurred.", statusText);
    else if (result.lastStatus === SlidesClientRenderStatus.AllRenderersFailed && mathJaxRenderedCount === 0)
      showError("Sorry, the renderers are down, an equation is too long, or an equation is misformed.", statusText);
    else
      $("#loading").html(statusText);
  };

  const handleFailure = function(msg: unknown, element: HTMLButtonElement) {
    $("#loading").html('');
    clearInterval(runDots);
    console.error("Error console errored!", msg, element);
    showError("Please ensure your equations are surrounded by $$ on both sides (or \\[ and an \\]), without any enters in between, or reload the page.", "Status: Error, please reload.");
    element.disabled = false;
  };

  const requestNextMathJaxBatch = function(element: HTMLButtonElement) {
    google.script.run
      .withSuccessHandler((response, userObject) => handleSuccess(response, userObject as HTMLButtonElement))
      .withFailureHandler((msg, userObject) => handleFailure(msg, userObject as HTMLButtonElement))
      .withUserObject(element)
      .replaceEquations(sizeRaw, delimiter, renderer);
  };

  // Returns false once the retries are used up.
  const rescanWhenSettled = function(element: HTMLButtonElement) {
    if (staleRescans >= STALE_RESCAN_DELAYS_MS.length) return false;
    setTimeout(() => requestNextMathJaxBatch(element), STALE_RESCAN_DELAYS_MS[staleRescans++]);
    return true;
  };

  const recordPlaced = function(sent: { options: SlidesClientRenderOptions }[], result: SlidesClientEquationRenderResult) {
    for (const index of result.placedIndexes || []) {
      placedEquationKeys.add(getPlacedEquationKey(sent[index].options));
    }
    if (result.successCount > 0) staleRescans = 0;
  };

  const handleMathJaxResponse = function(result: SlidesClientEquationRenderResult, element: HTMLButtonElement) {
    if (result.lastStatus === SlidesClientRenderStatus.ClientRender) {
      const scannedEquations = result.clientEquations || [];
      const equationsToRender = scannedEquations.filter(eq => !placedEquationKeys.has(getPlacedEquationKey(eq)));
      if (equationsToRender.length < scannedEquations.length) {
        // Anything new in an old copy has unreliable offsets too, so prefer a fresh scan. If the
        // slide never settles, still try the new ones: placement rechecks their text.
        if (rescanWhenSettled(element)) return;
        if (equationsToRender.length === 0) {
          finishMathJaxRender({ lastStatus: SlidesClientRenderStatus.Success, successCount: 0 }, element);
          return;
        }
      }
      if (equationsToRender.length === 0) {
        finishMathJaxRender({
          lastStatus: SlidesClientRenderStatus.AllRenderersFailed,
          successCount: 0
        }, element);
        return;
      }

      // REASON: Carry forward any successes the server included with this ClientRender batch.
      mathJaxRenderedCount += result.successCount;

      // REASON: measure the real per-font glyph widths (Canvas measureText) and attach them to each
      // equation's options FIRST, so the server can position images exactly for any font (not just
      // Arial). Then render each equation independently — a single MathJax failure must not force
      // the whole batch through legacy server renderers that cannot preserve Unicode text.
      attachGlyphTables(equationsToRender).then(() => mapWithConcurrency(equationsToRender, MATHJAX_CONCURRENCY_LIMIT, async eq => {
        try {
          return {
            ok: true as const,
            rendered: {
              options: eq,
              renderedEquationB64: await renderMathJaxEquation(eq).then(blob => blobToB64(blob))
            }
          };
        } catch (error) {
          reportMathJaxClientError("clientRenderEquation", error, {
            equation: eq.equation,
            equationLength: eq.equation.length
          });
          return {
            ok: false as const,
            options: eq
          };
        }
      }))
        .then(results => {
          const rendered = results
            .filter(result => result.ok)
            .map(result => result.rendered);
          const failed = results
            .filter(result => !result.ok)
            .map(result => ({ options: result.options }));
          // REASON: In auto mode, equations MathJax couldn't render fall back to the
          // server-side renderers (Texrendr/Sciweavers) per equation, so one bad
          // equation neither kills the batch (PR #61's concern) nor resends already-
          // rendered equations to the server (the pre-#61 whole-batch fallback).
          const handleFailedSet = () => {
            if (renderer === "auto") {
              (google.script.run as any)
                .withSuccessHandler((response: SlidesClientEquationRenderResult, userObject: HTMLButtonElement) => {
                  recordPlaced(failed, response);
                  handleMathJaxResponse(response, userObject);
                })
                .withFailureHandler((msg: unknown, userObject: HTMLButtonElement) => handleFailure(msg, userObject))
                .withUserObject(element)
                .clientRenderFailed(failed);
            } else {
              handleFailure(new Error(`MathJax failed to render ${failed.length} equation(s).`), element);
            }
          };

          if (rendered.length > 0) {
            (google.script.run as any)
              .withSuccessHandler((response: SlidesClientEquationRenderResult, userObject: HTMLButtonElement) => {
                recordPlaced(rendered, response);
                if (failed.length > 0) {
                  // REASON: This round's response won't pass through handleMathJaxResponse
                  // (the failed subset still needs the server round-trip), so fold its
                  // successes into the running count to keep the final summary accurate.
                  mathJaxRenderedCount += response.successCount || 0;
                  carriedChangedCount += response.changedCount || 0;
                  handleFailedSet();
                  return;
                }
                handleMathJaxResponse(response, userObject);
              })
              .withFailureHandler((msg: unknown, userObject: HTMLButtonElement) => handleFailure(msg, userObject))
              .withUserObject(element)
              .clientRenderComplete(rendered);
            return;
          }

          if (failed.length > 0) {
            handleFailedSet();
            return;
          }

          handleFailure(new Error("MathJax did not render any equations."), element);
        })
        .catch(error => {
          // Unexpected machinery failure — per-equation render errors are already
          // caught and reported above, so don't retry anything here.
          reportMathJaxClientError("clientRenderBatch", error, {
            equationCount: equationsToRender.length,
            // full equations so the failure is reproducible from logs alone
            equations: equationsToRender.map(eq => eq.equation),
          });
          handleFailure(error, element);
        });
      return;
    }

    mathJaxRenderedCount += result.successCount;
    if (result.lastStatus === SlidesClientRenderStatus.Success && result.successCount > 0) {
      requestNextMathJaxBatch(element);
      return;
    }

    const changedCount = (result.changedCount || 0) + carriedChangedCount;
    carriedChangedCount = 0;
    if (changedCount > 0) {
      if (rescanWhenSettled(element)) return;
      $("#loading").html('');
      clearInterval(runDots);
      element.disabled = false;
      showError("Your slides changed while equations were rendering. Please try again.", makeSlidesRenderStatusText(mathJaxRenderedCount));
      return;
    }

    finishMathJaxRender(result, element);
  };

  const handleSuccess = function(returnSuccess: number | SlidesClientEquationRenderResult, element: HTMLButtonElement) {
    // REASON: In auto mode, server returns object responses (like MathJax mode) for the one-at-a-time flow.
    if ((renderer === "mathjax" || renderer === "auto") && isSlidesEquationRenderResult(returnSuccess)) {
      handleMathJaxResponse(returnSuccess, element);
      return;
    }
    finishNumericRender(returnSuccess as number, element);
  };

  google.script.run
    .withSuccessHandler((returnSuccess, element) => handleSuccess(returnSuccess, element as HTMLButtonElement))
    .withFailureHandler((msg, element) => handleFailure(msg, element as HTMLButtonElement))
    .withUserObject(this)
    .replaceEquations(sizeRaw, delimiter, renderer);
}
    
    
function showDerenderFailure(error: any) {
  // REASON: server exceptions are not selection errors. Preserve their details
  // as escaped text so permissions/service failures can actually be diagnosed.
  const detail = typeof error === "string" ? error : error?.message || "Unknown server error.";
  console.error("Slides de-render failed.", error);
  showError("Could not de-render equations. " + $("<div>").text(detail).html(), "Status: Error, de-render failed.");
}

function editText(){
  this.disabled = true;
  $('#error').remove();
  $("#loading").html("Status: Loading");
  
  const runDots = runDotAnimation();
  const {sizeRaw, delimiter, renderer} = getCurrentSettings();
  google.script.run
    .withSuccessHandler(
      function(returnSuccess: { result: AutoLatexCommon.DerenderResult, successCount: number }, element) {
        $("#loading").html('');
        clearInterval(runDots);
        element.disabled = false;

          switch (returnSuccess.result) {
            case AutoLatexCommon.DerenderResult.InvalidUrl:
              showError("Cannot retrieve equation. The equation may not have been rendered by Auto-LaTeX.", "Status: Error, please ensure link is still on equation.");
              break;
            case AutoLatexCommon.DerenderResult.NullUrl:
              showError("Cannot retrieve equation. Is your cursor before an Auto-LaTeX rendered equation?", "Status: Error, please ensure link is still on equation.");
              break;
            case AutoLatexCommon.DerenderResult.EmptyEquation:
              showError("Cannot retrieve equation. Is your cursor before an Auto-LaTeX rendered equation?", "Status: Error, please move cursor before inline equation.");
              break;
            case AutoLatexCommon.DerenderResult.NonExistentElement:
              showError("No image found in your selection. Click the rendered equation image (shift-click to select several) and try again.", "Status: Error, please select the equation image.");
              break;
            case AutoLatexCommon.DerenderResult.CursorNotFound:
              showError("Nothing is selected. Click the rendered equation image (shift-click to select several) and try again.", "Status: Error, please select the equation image.");
              break;
            case AutoLatexCommon.DerenderResult.Success:
            default: {
              const n = returnSuccess.successCount || 1;
              $("#loading").html(`Status: ${n} equation${n === 1 ? "" : "s"} de-rendered.`);
              break;
            }
          }
      })
    .withFailureHandler(
      function(msg, element) {
        $("#loading").html('');
        clearInterval(runDots);
        showDerenderFailure(msg);
        element.disabled = false;
    })
    .withUserObject(this)
    .editEquations(sizeRaw, delimiter, renderer);
}

    
function undoAll(){
  this.disabled = true;
  $('#error').remove();
  $("#loading").html("Status: Loading");
  //var div = $('<div id="clickmsg" class="text">' + 'Ctrl + q detected' + '</div>');
  //$('#button-bar').after(div);
  
  const runDots = runDotAnimation();
  const {delimiter} = getCurrentSettings();
  google.script.run
  .withSuccessHandler(
    function(returnSuccess, element) {
      $("#loading").html('');
      clearInterval(runDots);
      element.disabled = false;
      $("#loading").html("Status: " + 0 + " equations de-rendered.");
      if(returnSuccess < 0){
        $("#loading").html("Status: " + "No"          + " equations de-rendered.");
        showError("Cannot find any equations.", "Status: Error, please click equation image.");
      }
      else if(returnSuccess == 0)
        $("#loading").html("Status: " + "No"          + " equations found to de-render.");
      else if(returnSuccess == 1)
        $("#loading").html("Status: " + returnSuccess + " equation de-rendered.");
      else
        $("#loading").html("Status: " + returnSuccess + " equations de-rendered.");
    })
  .withFailureHandler(
    function(msg, element) {
      $("#loading").html('');
      clearInterval(runDots);
      showDerenderFailure(msg);
      element.disabled = false;
    })
  .withUserObject(this)
  .removeAll(delimiter);
}

//ctrl+m to show developer key
$(document).keydown(function(e){ 
  if((e.ctrlKey && e.keyCode == 77)){
    $('#error').remove();
    
    google.script.run.withSuccessHandler(
      function(msg) {
        console.error('myFunction() yielded an error: ' + msg);
        $("#loading").html("Dev key for debugging: " + msg); //ADQsr0ZOimwdc5HmC+UsixLRc3UcLUweHoxoGd9uDOdSv9LgENOI11dsB9A0Jd2lNQI2PSrx3x0C

      })
    .withFailureHandler(
      function(msg) {
        $("#loading").html("Dev failed key for debugging: " + msg);
      })
    .withUserObject(this)
    .getKey();
  }
});

// Supposed to take keyboard shortcuts, but only local.
$(document).keydown(function(e){
  if((e.ctrlKey && e.keyCode == 81)){
    $('#error').remove();
    $("#loading").html("Status: Loading");
    //var div = $('<div id="clickmsg" class="text">' + 'Ctrl + q detected' + '</div>');
    //$('#button-bar').after(div);
    
    const runDots = runDotAnimation();
    const {delimiter} = getCurrentSettings();
    google.script.run
    .withSuccessHandler(
      function(returnSuccess) {
        $("#loading").html('');
        clearInterval(runDots);
        $("#loading").html("Status: " + 0 + " equations de-rendered.");
        if(returnSuccess < 0){
          $("#loading").html("Status: " + "No"          + " equations de-rendered.");
          showError("Cannot find any equations.", "Status: Error, please select image.");
        }
        else if(returnSuccess == 0)
          $("#loading").html("Status: " + "No"          + " equations found to de-render.");
        else if(returnSuccess == 1)
          $("#loading").html("Status: " + returnSuccess + " equation de-rendered.");
        else
          $("#loading").html("Status: " + returnSuccess + " equations de-rendered.");
      })
    .withFailureHandler(
      function(msg) {
        $("#loading").html('');
        clearInterval(runDots);
        showDerenderFailure(msg);
      })
    .removeAll(delimiter);
  }
});

/**
 * Inserts a div that contains an error message after a given element.
 *
 * @param msg1 The status to display.
 * @param msg2 The error message to display.
 */
function showError(msg1: any, msg2: any) {//CHANGE TO OTHER DIV WHEN PUBLISHING
  //var div = $('<div id="error" class="error">' + msg + '</div>');
  var div = $('<div id="error" class="error">' + msg1  + '</div>');
  $('#loading').after(div);
  $('#loading').html(msg2);
}
