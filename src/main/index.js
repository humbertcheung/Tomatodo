/**
 * Main process entry — wires DB, windows, IPC, tray, menu, reminders.
 * Original implementation. Electron-vite bundles to CJS here.
 */
import { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, nativeImage, screen } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import * as db from './db'
import { setupTray, rebuildTray, refreshTrayMenu, updateTrayTitle, showQuickPanel, hideQuick, registerGlobalShortcut, destroyTray } from './tray'
import { buildAppMenu } from './menu'
import { startReminders, stopReminders } from './reminders'
import { setMiniLang } from '@shared/i18n-mini'
import { deriveNextOccurrence } from '@shared/recurrence'
import { getPomodoro, startPomodoro, pausePomodoro, resetPomodoro, restorePomodoro, switchPomodoroMode, setPomodoroTickHook, setPomodoroClickHook, setPomodoroPhaseEndHook, notifyPhaseEnd } from './pomodoro'
import { getWeather, invalidateWeatherCache, setWeatherRevealHook } from './weather'
import { startWidgetServer } from './widget-server.js'
import { htmlToRtf, htmlToText, rtfToHtml } from '@shared/rtf'
import { registerSpeechIpc } from './speech'
import { backupStatus, backupStatusAfter, runBackup, restoreFromBackup, openBackupDir, openNotesDir, startBackupScheduler } from './backup'

let mainWindow = null
let focusWindow = null
let quitting = false
// the card's pin: floating (the default) or the topmost layer
let cardPinned = false

/**
 * The pomodoro minimal mode is a window of its own — locked to 320×140.
 *
 * It used to shrink the MAIN window down to a card and grow it back, which
 * left the normal UI stuck in a narrow window whenever the restore was
 * missed (the Esc key flipped the flag without restoring the bounds).
 * A separate window has nothing to restore: the main window keeps its size
 * for good.
 */
const FOCUS_W = 320
const FOCUS_H = 140

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    revealMainWindow()
    // deep link in argv on Windows/Linux
    const url = argv.find((a) => a.startsWith('ms-to-do://'))
    if (url) handleDeepLink(url)
  })
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 932,
    height: 700,
    minWidth: 360,
    minHeight: 480,
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f24' : '#fafafb',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  mainWindow.once('ready-to-show', () => { mainWindow.show(); startMenuGuard() })
  mainWindow.on('show', () => startMenuGuard())
  mainWindow.on('hide', () => { stopMenuGuard(); stopKeepOnTop() })
  mainWindow.on('close', (e) => {
    // close-to-tray keeps menu bar presence (observed "app icon in Dock / Menu Bar" behavior)
    if (!quitting && db.getSetting('closeToTray', true) && db.getSetting('showTray', true)) {
      e.preventDefault()
      mainWindow.hide()
    }
  })

  // headless UI review hook: TODOMENU_SHOT=<dir> captures screenshots then quits
  if (process.env.TODOMENU_SHOT) {
    const shotDir = process.env.TODOMENU_SHOT
    fs.mkdirSync(shotDir, { recursive: true })
    if (process.env.TODOMENU_DARK) db.setSetting('theme', 'dark')
    mainWindow.once('ready-to-show', async () => {
      mainWindow.show()
      if (process.env.TODOMENU_DEMO) { seedDemo(); broadcastChanged() }
      await new Promise((r) => setTimeout(r, 1600))
      // give async side panels (weather) time to resolve before capturing
      if (process.env.TODOMENU_WEATHER_WAIT !== '0') await new Promise((r) => setTimeout(r, 9000))
      try {
        // weather IPC probe (diagnostics)
        if (process.env.TODOMENU_WXDEBUG) {
          try {
            const wx = await mainWindow.webContents.executeJavaScript(
              `(async () => {
                const url = await window.api?.assetUrl?.('tomato-cutout.png')
                const img = document.querySelector('.tomato-img')
                const hero = document.querySelector('.hero')
                const card = document.querySelector('.task-card')
                const bar = document.querySelector('.add-myday')
                const rectOf = (el) => el ? { x: Math.round(el.getBoundingClientRect().x), w: Math.round(el.getBoundingClientRect().width) } : null
                const rects = {
                  hero: rectOf(hero), card: rectOf(card), dockedBar: rectOf(bar),
                  tasksScroll: rectOf(document.querySelector('.tasks-scroll')),
                  gutter: getComputedStyle(document.querySelector('.tasks-scroll')).scrollbarGutter
                }
                const inner = document.querySelector('.hero-inner')
                const wx = document.querySelector('.wx')
                return JSON.stringify({
                  url,
                  rects,
                  hasApi: !!window.api?.weather,
                  heroInner: inner ? { w: inner.offsetWidth, h: inner.offsetHeight, text: inner.textContent.slice(0, 30) } : null,
                  wxBox: wx ? { w: wx.offsetWidth, h: wx.offsetHeight } : null,
                  stacked: !!document.querySelector('.hero.stacked'),
                  errors: (window.__errs || []).slice(0, 3)
                })
              })()`, true)
            fs.writeFileSync(path.join(shotDir, 'wx.json'), String(wx))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'wx.json'), 'EXEC-FAIL:' + e) }
        }
        const img = await mainWindow.webContents.capturePage()
        fs.writeFileSync(
          path.join(shotDir, process.env.TODOMENU_DARK ? 'main-dark.png' : 'main.png'),
          img.toPNG()
        )
        // notes view shot (+ note detail for overflow check)
        if (process.env.TODOMENU_NOTES) {
          await mainWindow.webContents.executeJavaScript("window.__todoDebug.switchMode('note')", true)
          await new Promise((r) => setTimeout(r, 900))
          const nimg = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(shotDir, process.env.TODOMENU_DARK ? 'notes-dark.png' : 'notes.png'), nimg.toPNG())
          await mainWindow.webContents.executeJavaScript(
            "window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0]?.id || null", true)
          await new Promise((r) => setTimeout(r, 700))
          const ndimg = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(shotDir, 'note-detail.png'), ndimg.toPNG())
          // geometry persistence + overflow growth verification
          try {
            const geom = await mainWindow.webContents.executeJavaScript(
              `(async () => {
                const id = window.__todoDebug.state.notes[0]?.id
                const before = document.querySelector('.sticky-pop')?.getBoundingClientRect()
                // simulate: persist a geometry, reopen, and read it back
                const saved = (await window.api.settings.get('noteWindows')) || {}
                saved[id] = { x: 120, y: 80, w: 420, h: 300 }
                await window.api.settings.set('noteWindows', saved)
                window.__todoDebug.state.notePopupId = null
                await new Promise(r => setTimeout(r, 120))
                window.__todoDebug.state.notePopupId = id
                await new Promise(r => setTimeout(r, 400))
                const rect = document.querySelector('.sticky-pop')?.getBoundingClientRect()
                // overflow test: push the sticky beyond the viewport
                const res = await window.api.window.ensureBounds({ x: 40, y: 40, w: 900, h: 700 })
                return JSON.stringify({
                  before: before ? { w: Math.round(before.width), h: Math.round(before.height) } : null,
                  restored: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : null,
                  grew: res ? { w: res.width, h: res.height } : null,
                  vw: window.innerWidth, vh: window.innerHeight
                })
              })()`, true)
            fs.writeFileSync(path.join(shotDir, 'geom.json'), String(geom))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'geom.json'), 'FAIL:' + (e?.message || e)) }

          // stickies popup shot
          try {
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.selectedNoteId = null; window.__todoDebug.state.notePopupId = window.__todoDebug.state.notes[0]?.id || null", true)
            await new Promise((r) => setTimeout(r, 700))
            const pimg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'note-popup.png'), pimg.toPNG())
            // the delete confirmation must paint ABOVE the sticky popup
            await mainWindow.webContents.executeJavaScript(
              "document.querySelector('.sp-del')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))", true)
            await new Promise((r) => setTimeout(r, 700))
            const dimg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'note-delete-confirm.png'), dimg.toPNG())
            const layer = await mainWindow.webContents.executeJavaScript(
              `(() => {
                const modal = document.querySelector('.modal-backdrop')
                const sticky = document.querySelector('.sticky-pop')
                const btn = document.querySelector('.modal .dlg-actions .btn')
                if (!modal || !sticky) return JSON.stringify({ modal: !!modal, sticky: !!sticky })
                const m = getComputedStyle(modal)
                const s = getComputedStyle(sticky)
                // what actually paints on top: the topmost element at the button's centre
                const r = btn.getBoundingClientRect()
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
                return JSON.stringify({
                  modal: true, sticky: true,
                  modalZ: m.zIndex, stickyZ: s.zIndex,
                  modalAbove: parseInt(m.zIndex, 10) > parseInt(s.zIndex, 10),
                  hitIsDialog: !!(hit && hit.closest('.modal')),
                  dialogTitle: document.querySelector('.modal .dlg-head h3')?.textContent || ''
                })
              })()`, true)
            fs.writeFileSync(path.join(shotDir, 'layer.json'), String(layer))
            await mainWindow.webContents.executeJavaScript(
              "document.querySelector('.modal-backdrop')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))", true)
            await new Promise((r) => setTimeout(r, 300))
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.notePopupId = null", true)
            await new Promise((r) => setTimeout(r, 300))

            // probe: deleting a note must delete its RTF document too
            try {
              const del = await mainWindow.webContents.executeJavaScript(`(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const id = window.__todoDebug.state.notes[0]?.id
                const note = window.__todoDebug.state.notes[0]
                const before = await window.api.notes.readFile(id)
                window.__todoDebug.state.notePopupId = id
                await sleep(500)
                document.querySelector('.sp-del')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(500)
                document.querySelector('.modal .btn.primary, .modal .btn.danger-fill')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(900)
                const after = await window.api.notes.readFile(id)
                const stillListed = window.__todoDebug.state.notes.some(n => n.id === id)
                return JSON.stringify({ id, hadContentBefore: !!before, fileGone: after === null, stillListed })
              })()`, true)
              fs.writeFileSync(path.join(shotDir, 'delete-probe.json'), String(del))
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'delete-probe.json'), 'FAIL:' + (e?.message || e)) }
          } catch (e) { console.error('POPUP SHOT FAILED:', e?.message || e) }
          await mainWindow.webContents.executeJavaScript("window.__todoDebug.switchMode('todo')", true)
          await new Promise((r) => setTimeout(r, 500))
        }
        // backup probe: run a backup through the real IPC path
        if (process.env.TODOMENU_BACKUP) {
          try {
            const r = await mainWindow.webContents.executeJavaScript(
              "window.api.backupRun()", true)
            const st = await mainWindow.webContents.executeJavaScript(
              "window.api.backupStatus()", true)
            fs.writeFileSync(path.join(shotDir, 'backup-probe.json'), JSON.stringify({ run: r, status: st }, null, 2))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'backup-probe.json'), 'FAIL:' + (e?.message || e)) }
        }
        // settings screenshot (the data tab holds the backup section)
        if (process.env.TODOMENU_SETTINGS) {
          try {
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.settingsOpen = true", true)
            await new Promise((r) => setTimeout(r, 700))
            await mainWindow.webContents.executeJavaScript(
              "[...document.querySelectorAll('.side-tab')].find(el => el.textContent.includes('数据'))?.click()",
              true)
            await new Promise((r) => setTimeout(r, 600))
            const simg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'settings-data.png'), simg.toPNG())
            // probe: does a setting survive the IPC round trip?
            try {
              const probe = await mainWindow.webContents.executeJavaScript(`(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const out = {}
                // 1) settings:set round trip
                await window.api.settings.set('quickSectionOrder', ['due', 'notes', 'myday'])
                await sleep(300)
                out.sectionOrderReadBack = await window.api.settings.get('quickSectionOrder')
                out.sectionOrderInState = window.__todoDebug.state.settings.quickSectionOrder
                // 2) backup settings round trip
                await window.api.backupSettings({ enabled: true, freq: 'weekly', time: '09:30' })
                await sleep(300)
                const bs = await window.api.backupStatus()
                out.backup = { enabled: bs.enabled, freq: bs.freq, time: bs.time }
                // 3) the backup switch: simulate a real click and check it sticks
                const sw = document.querySelector('.switch input')
                out.switchExists = !!sw
                out.switchHasTrack = !!document.querySelector('.switch-track')
                if (sw) {
                  sw.checked = true
                  sw.dispatchEvent(new Event('change', { bubbles: true }))
                  await sleep(700)
                  out.switchCheckedAfterClick = document.querySelector('.switch input')?.checked
                  const bs2 = await window.api.backupStatus()
                  out.enabledAfterClick = bs2.enabled
                }
                // 4) does the drag handler fire? (open the tab that has the cards)
                const tabs = [...document.querySelectorAll('.side-tab')]
                for (const tb of tabs) {
                  if (document.querySelector('.order-card')) break
                  tb.click()
                  await sleep(250)
                }
                out.tabWithCards = document.querySelector('.side-tab.active')?.textContent?.trim() || '?'
                const cards = document.querySelectorAll('.order-card')
                out.orderCards = cards.length
                out.cardLabels = [...cards].map(c => c.textContent.trim())
                if (cards.length >= 2) {
                  const dt = new DataTransfer()
                  cards[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
                  cards[1].dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
                  cards[1].dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
                  await sleep(400)
                  out.afterDrop = await window.api.settings.get('quickSectionOrder')
                }
                // 5) the section-order cards now live in the tray tab
                out.orderInTrayTab = [...document.querySelectorAll('.side-tab')].some(tb =>
                  tb.textContent.includes('菜单栏') && tb.classList.contains('active'))
                return JSON.stringify(out)
              })()`, true)
              fs.writeFileSync(path.join(shotDir, 'settings-probe.json'), String(probe))
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'settings-probe.json'), 'FAIL:' + (e?.message || e)) }
            // also capture the tray tab (it holds the quick-panel section order)
            try {
              await mainWindow.webContents.executeJavaScript(
                "[...document.querySelectorAll('.side-tab')].find(el => el.textContent.includes('菜单栏'))?.click()",
                true)
              await new Promise((r) => setTimeout(r, 600))
              const timg = await mainWindow.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'settings-tray.png'), timg.toPNG())
            } catch { /* ignore */ }
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.settingsOpen = false", true)
            await new Promise((r) => setTimeout(r, 300))
          } catch (e) { console.error('SETTINGS SHOT FAILED:', e?.message || e) }
        }
        // attachment probe: adding an attachment must update the open card
        if (process.env.TODOMENU_ATTACH) {
          try {
            const att = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const out = {}
              // open the first task so the detail panel shows
              const card = document.querySelector('.task-card')
              card?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
              await sleep(700)
              const id = window.__todoDebug.state.selectedTaskId
              out.taskId = id || null
              const chipsBefore = document.querySelectorAll('.meta-chip').length
              out.chipsBefore = chipsBefore
              // add a link attachment straight through the store
              await window.api.attachments.create({
                task_id: id, type: 'link', name: 'test link', path_or_url: 'https://example.com'
              })
              await sleep(900)
              const after = [...document.querySelectorAll('.meta-chip')].map(c => c.textContent.trim())
              out.chipsAfter = after
              // the attachment chips carry their own classes
              out.linkChipShown = document.querySelectorAll('.link-chip').length > 0
              out.fileChipShown = document.querySelectorAll('.file-chip').length > 0
              out.linkChipText = document.querySelector('.link-chip')?.textContent.trim() || null
              // remove it again so the probe leaves no trace
              const atts = await window.api.attachments.listByTask(id)
              for (const a of atts) await window.api.attachments.remove(a.id)
              await sleep(500)
              return JSON.stringify(out)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'attach-probe.json'), String(att))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'attach-probe.json'), 'FAIL:' + (e?.message || e)) }
        }
        // pomodoro focus shot
        if (process.env.TODOMENU_POMO) {
          await mainWindow.webContents.executeJavaScript("window.__todoDebug.startFocus()", true)
          await new Promise((r) => setTimeout(r, 1400))
          const pimg = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(shotDir, 'focus.png'), pimg.toPNG())
          await mainWindow.webContents.executeJavaScript("window.__todoDebug.setFocus(false)", true)
          await new Promise((r) => setTimeout(r, 400))
        }
        // in-process data-flow verification: complete → switch views → read counts
        if (process.env.TODOMENU_FLOW) {
          try {
            const flow = await mainWindow.webContents.executeJavaScript(`(async () => {
              const d = window.__todoDebug
              d.openView('smart', 'myday')
              await new Promise(r => setTimeout(r, 400))
              const before = d.counts()
              await d.toggleFirst()
              const after = d.counts()
              d.openView('smart', 'completed')
              await new Promise(r => setTimeout(r, 400))
              const completedView = d.counts()
              d.openView('smart', 'open')
              await new Promise(r => setTimeout(r, 400))
              const openViewCounts = d.counts()
              d.openView('smart', 'myday')
              await new Promise(r => setTimeout(r, 400))
              const mydayAgain = d.counts()
              return JSON.stringify({ before, after, completedView, openView: openViewCounts, mydayAgain })
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'flow.json'), flow)
            // background render path: preset color then image
            const testPng = path.join(shotDir, 'testbg.png')
            const buf = Buffer.alloc(64 * 64 * 4)
            for (let i = 0; i < buf.length; i += 4) { buf[i] = 226; buf[i + 1] = 205; buf[i + 2] = 245; buf[i + 3] = 255 }
            fs.writeFileSync(testPng, nativeImage.createFromBitmap(buf, { width: 64, height: 64 }).toPNG())
            await db.setSetting('bgColor', 'dawn')
            mainWindow.webContents.reload()
            await new Promise((r) => setTimeout(r, 1400))
            const bgimg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'bg-color.png'), bgimg.toPNG())
            await db.setSetting('bgImage', testPng)
            await db.setSetting('bgColor', null)
            mainWindow.webContents.reload()
            await new Promise((r) => setTimeout(r, 1400))
            const bgimg2 = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'bg-image.png'), bgimg2.toPNG())
            await db.setSetting('bgImage', null)
          } catch (e) { console.error('flow failed', e) }
          app.quit()
          return
        }

        // stacked hero shot (narrow window → vertical layout)
        if (process.env.TODOMENU_STACK) {
          mainWindow.setSize(560, 900)
          await new Promise((r) => setTimeout(r, 900))
          const stimg = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(shotDir, 'stacked.png'), stimg.toPNG())
          // resize-handle probe: simulate a drag on the corner handle
          try {
            const resizeTest = await mainWindow.webContents.executeJavaScript(
              `(async () => {
                if (!window.__todoDebug.state.notePopupId) {
                  window.__todoDebug.state.notePopupId = window.__todoDebug.state.notes[0]?.id || null
                  await new Promise(r => setTimeout(r, 400))
                }
                const pop = document.querySelector('.sticky-pop')
                const handle = document.querySelector('.sp-resize')
                if (!pop || !handle) return JSON.stringify({ handle: !!handle, pop: !!pop })
                const before = pop.getBoundingClientRect().width
                const hr = handle.getBoundingClientRect()
                handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: hr.x + 4, clientY: hr.y + 4 }))
                window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: hr.x + 104, clientY: hr.y + 64 }))
                window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
                await new Promise(r => setTimeout(r, 250))
                const after = pop.getBoundingClientRect().width
                return JSON.stringify({ handle: true, before: Math.round(before), after: Math.round(after) })
              })()`, true)
            fs.writeFileSync(path.join(shotDir, 'resize.json'), String(resizeTest))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'resize.json'), 'FAIL:' + (e?.message || e)) }

          const boxes = await mainWindow.webContents.executeJavaScript(
            `(() => {
              const r = (el) => el ? { h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) } : null
              const hero = document.querySelector('.hero')
              const split = document.querySelector('.hero-split')
              return JSON.stringify({
                hero: r(hero), split: r(split),
                inner: r(document.querySelector('.hero-inner')),
                wx: r(document.querySelector('.wx')),
                chart: r(document.querySelector('.wx-chart')),
                canvas: r(document.querySelector('.wx-chart canvas')),
                now: r(document.querySelector('.wx-now')),
                tabs: r(document.querySelector('.wx-tabs'))
              })
            })()`, true)
          fs.writeFileSync(path.join(shotDir, 'boxes.json'), String(boxes))
          mainWindow.setSize(1180, 780)
          await new Promise((r) => setTimeout(r, 600))
        }

        // narrow window shot (sidebar should auto-hide)
        if (process.env.TODOMENU_NARROW) {
          mainWindow.setSize(480, 700)
          await new Promise((r) => setTimeout(r, 900))
          const wimg = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(shotDir, 'narrow.png'), wimg.toPNG())
          mainWindow.setSize(1180, 780)
        }
        // quick panel shot
        if (process.env.TODOMENU_QUICK) {
          showQuickPanel(true)
          await new Promise((r) => setTimeout(r, 1500))
          const qw = BrowserWindow.getAllWindows().find((w) => w !== mainWindow)
          if (qw) {
            const qi = await qw.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'quick.png'), qi.toPNG())
            try {
              const out = await qw.webContents.executeJavaScript(`(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const o = {}
                o.sections = [...document.querySelectorAll('.qsect-label')].map(e => e.textContent.trim())
                o.taskWeight = document.querySelector('.qtask-title')
                  ? getComputedStyle(document.querySelector('.qtask-title')).fontWeight : null
                o.noteWeight = document.querySelector('.qn-title')
                  ? getComputedStyle(document.querySelector('.qn-title')).fontWeight : null
                o.pinBtn = !!document.querySelector('.qpin')
                document.querySelector('.qn-title')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(500)
                const rich = document.querySelector('.qrich')
                o.rich = { present: !!rich, br: rich ? rich.innerHTML.includes('<br>') : false, p: rich ? rich.innerHTML.includes('<p') : false }
                // expand a note row and click 打开 — the popup chain
                document.querySelector('.qn-title')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(400)
                o.openBtn = !!document.querySelector('.qopen-btn')
                document.querySelector('.qopen-btn')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                return JSON.stringify(o)
              })()`, true)
              fs.writeFileSync(path.join(shotDir, 'quick-probe.json'), String(out))
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'quick-probe.json'), 'FAIL:' + (e?.message || e)) }
            // the main window should now show the sticky popup
            await new Promise((r) => setTimeout(r, 2000))
            try {
              const st = await mainWindow.webContents.executeJavaScript(
                `JSON.stringify({ popup: !!document.querySelector('.sticky-pop'), title: document.querySelector('.sp-name')?.value || '' })`, true)
              fs.writeFileSync(path.join(shotDir, 'note-open-probe.json'), String(st))
              const cap = await mainWindow.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'note-opened.png'), cap.toPNG())
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'note-open-probe.json'), 'FAIL:' + (e?.message || e)) }
          }
          // quick-panel resize: persist → reopen at the saved size → narrow fit
          if (process.env.TODOMENU_QRESIZE) {
            try {
              const qw2 = BrowserWindow.getAllWindows().find((w) => w !== mainWindow)
              const res = { resizable: qw2.isResizable(), min: qw2.getMinimumSize() }
              // 1) resize programmatically → the debounced persistence lands
              qw2.setSize(560, 700, false)
              await new Promise((r) => setTimeout(r, 700))
              res.savedAfterResize = db.getSetting('quickPanelSize', null)
              // 2) hide + reopen → the saved size must be re-applied
              hideQuick()
              await new Promise((r) => setTimeout(r, 400))
              showQuickPanel(true)
              await new Promise((r) => setTimeout(r, 600))
              const qw3 = BrowserWindow.getAllWindows().find((w) => w !== mainWindow)
              res.reopenedSize = qw3.getSize()
              res.saved = db.getSetting('quickPanelSize', null)
              // 3) narrow fit: no horizontal overflow, header intact
              qw3.setSize(360, 420, false)
              await new Promise((r) => setTimeout(r, 500))
              res.narrow = await qw3.webContents.executeJavaScript(`(() => {
                const de = document.documentElement
                return JSON.stringify({
                  overflowX: de.scrollWidth > de.clientWidth,
                  scrollW: de.scrollWidth, clientW: de.clientWidth,
                  titleTruncated: (() => {
                    const el = document.querySelector('.qtitle')
                    return el ? el.scrollWidth > el.clientWidth : null
                  })(),
                  pomoVisible: !!document.querySelector('.qpomo'),
                  countsVisible: !!document.querySelector('.qcounts'),
                  panelFills: Math.abs(document.querySelector('.qpanel').getBoundingClientRect().height - (innerHeight - 12)) < 2
                })
              })()`, true)
              res.narrow = JSON.parse(res.narrow)
              const capn = await qw3.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'quick-narrow.png'), capn.toPNG())
              // 4) wide fit
              qw3.setSize(640, 800, false)
              await new Promise((r) => setTimeout(r, 500))
              res.wide = await qw3.webContents.executeJavaScript(`(() => {
                const de = document.documentElement
                return JSON.stringify({ overflowX: de.scrollWidth > de.clientWidth, w: de.clientWidth })
              })()`, true)
              res.wide = JSON.parse(res.wide)
              const capw = await qw3.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'quick-wide.png'), capw.toPNG())
              fs.writeFileSync(path.join(shotDir, 'qresize.json'), JSON.stringify(res, null, 2))
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'qresize.json'), 'FAIL:' + (e?.message || e)) }
            hideQuick()
          }
          hideQuick()
        }
        // focused review probe (round-D items)
        if (process.env.TODOMENU_REVIEW) {
          try {
            // 1) quick panel: expanded note keeps its line breaks
            showQuickPanel(true)
            await new Promise((r) => setTimeout(r, 1600))
            const qw = BrowserWindow.getAllWindows().find((w) => w !== mainWindow)
            let rich = null
            if (qw) {
              rich = await qw.webContents.executeJavaScript(`(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const titles = [...document.querySelectorAll('.qn-title')]
                let found = null
                for (const ti of titles) {
                  ti.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                  await sleep(300)
                  const rich = document.querySelector('.qrich')
                  if (rich) {
                    const rec = {
                      hasBr: rich.innerHTML.includes('<br>'),
                      openBtn: !!document.querySelector('.qopen-btn'),
                      html: rich.innerHTML.slice(0, 120)
                    }
                    if (!found) found = rec
                    if (rec.hasBr) return JSON.stringify(rec)
                  }
                }
                return found ? JSON.stringify(found) : 'null'
              })()`, true)
            }
            // 1b) quick panel: the pomodoro shortcut
            let pomo = null
            if (qw) {
              const readJs = `(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const strip = document.querySelector('.qpomo')
                if (!strip) return JSON.stringify({ present: false })
                const read = () => ({
                  clock: document.querySelector('.qpomo-clock')?.textContent?.trim(),
                  live: strip.classList.contains('live'),
                  hasTomatoImg: !!document.querySelector('.qpomo-tomato img'),
                  inHeader: !!document.querySelector('.qhead .qpomo'),
                  cardH: Math.round(strip.getBoundingClientRect().height),
                  headH: Math.round(document.querySelector('.qhead')?.getBoundingClientRect().height || 0),
                  leftOfCounts: (() => {
                    const c = document.querySelector('.qpomo')?.getBoundingClientRect()
                    const n = document.querySelector('.qcounts')?.getBoundingClientRect()
                    return c && n ? n.left - c.right : null
                  })()
                })
                const before = read()
                document.querySelector('.qpomo-tomato')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(1500)
                const running = read()
                return JSON.stringify({ before, running })
              })()`
              const step2Js = `(async () => {
                const sleep = (ms) => new Promise(r => setTimeout(r, ms))
                const read = () => ({
                  clock: document.querySelector('.qpomo-clock')?.textContent?.trim(),
                  live: document.querySelector('.qpomo')?.classList.contains('live'),
                  inHeader: !!document.querySelector('.qhead .qpomo'),
                  cardH: Math.round(document.querySelector('.qpomo')?.getBoundingClientRect().height || 0),
                  headH: Math.round(document.querySelector('.qhead')?.getBoundingClientRect().height || 0)
                })
                document.querySelector('.qpomo-tomato')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(500)
                const paused = read()
                return JSON.stringify({ paused })
              })()`
              const first = JSON.parse(await qw.webContents.executeJavaScript(readJs, true))
              const cap = await qw.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'quick-pomo.png'), cap.toPNG())
              const second = JSON.parse(await qw.webContents.executeJavaScript(step2Js, true))
              pomo = JSON.stringify({ ...first, ...second })
            }
            hideQuick()
            await new Promise((r) => setTimeout(r, 400))
            const rev = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              window.__todoDebug.switchMode('note')
              await sleep(700)
              // 2) note card hover: the action buttons must not move the content
              const card = document.querySelector('.note-card')
              if (card) {
                const acts = card.querySelector('.nc-actions')
                const h0 = card.getBoundingClientRect().height
                const t0 = card.querySelector('.nc-title')?.getBoundingClientRect().top
                card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
                await sleep(250)
                const h1 = card.getBoundingClientRect().height
                const t1 = card.querySelector('.nc-title')?.getBoundingClientRect().top
                o.card = {
                  pos: acts ? getComputedStyle(acts).position : null,
                  h0: Math.round(h0), h1: Math.round(h1),
                  dy: (t0 !== undefined && t1 !== undefined) ? Math.round(t1 - t0) : null
                }
              }
              // 2b) the minimal tomato card — a window of its own, so the
              // main window knows nothing about it
              o.focus = { compact: false }
              // 3) note editor toolbar: the ordered-list button is an icon
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0]?.id || null
              await sleep(900)
              o.toolbar = (() => {
                const btns = [...document.querySelectorAll('.nd-fmt')]
                return {
                  count: btns.length,
                  icons: btns.filter(b => b.querySelector('svg')).length,
                  texts: btns.map(b => b.textContent.trim()).filter(Boolean),
                  lastIsIcon: btns.length ? !!btns[btns.length - 1].querySelector('svg') : false
                }
              })()
              return JSON.stringify(o)
            })()`, true)
            // proof shot of the minimal tomato card (its own window)
            try {
              openFocusWindow()
              await new Promise((r) => setTimeout(r, 1200))
              const fw = focusWindow
              const fimg = fw && !fw.isDestroyed() ? await fw.webContents.capturePage() : null
              fs.writeFileSync(path.join(shotDir, 'focus-card.png'), fimg ? fimg.toPNG() : 'FAIL:no focus window')
              closeFocusWindow()
            } catch (e) { fs.writeFileSync(path.join(shotDir, 'focus-card.png'), 'FAIL:' + (e?.message || e)) }
            fs.writeFileSync(path.join(shotDir, 'review.json'), JSON.stringify({
              rich: rich ? JSON.parse(rich) : null,
              pomo: pomo ? JSON.parse(pomo) : null,
              main: JSON.parse(rev)
            }))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'review.json'), 'FAIL:' + (e?.message || e)) }
        }
        // format-painter probe: ⌥⌘C / ⌥⌘V in all three editors
        if (process.env.TODOMENU_PAINT) {
          try {
            const out = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              // synthetic key press: key is "ç" (the macOS dead-key result) —
              // the handler must match on e.code
              const press = (el, code, key) => el.dispatchEvent(new KeyboardEvent('keydown', {
                bubbles: true, cancelable: true, metaKey: true, altKey: true, code, key
              }))
              const select = (r) => { const s = getSelection(); s.removeAllRanges(); s.addRange(r) }

              // ---- 1) the task note editor (TaskDetail) ----
              // the review probe leaves the app in note mode — switch back
              window.__todoDebug.switchMode('todo')
              await sleep(600)
              const task = window.__todoDebug.state.tasks.find(t => t.status !== 'completed')
                || window.__todoDebug.state.tasks[0]
              await window.api.tasks.update(task.id, { note_html: '<p><b>加粗文字</b>普通文字呀 更多内容</p>' })
              window.__todoDebug.state.selectedTaskId = task.id
              await sleep(700)
              const ed = document.querySelector('.note-body')
              o.taskEditorFound = !!ed
              o.taskMode = window.__todoDebug.state.mode
              if (ed) {
                ed.innerHTML = '<p><b>加粗文字</b>普通文字呀 更多内容</p>'
                // copy the bold style (⌥⌘C — key deliberately the dead-key "ç")
                const b = ed.querySelector('b')
                const r1 = document.createRange(); r1.selectNodeContents(b)
                select(r1)
                press(ed, 'KeyC', 'ç')
                await sleep(150)
                o.copyToast = document.body.innerText.includes('样式已复制')
                // paint onto the plain run
                const plain = [...ed.querySelector('p').childNodes].find(n => n.nodeType === 3 && n.textContent.includes('普通文字呀'))
                const r2 = document.createRange()
                r2.setStart(plain, plain.textContent.indexOf('普通文字呀'))
                r2.setEnd(plain, plain.textContent.indexOf('普通文字呀') + 5)
                select(r2)
                press(ed, 'KeyV', 'v')
                await sleep(200)
                o.pastedHtml = ed.innerHTML.slice(0, 160)
                o.pasteToast = document.body.innerText.includes('样式已粘贴')
                // collapsed caret → expands to the word under it
                const node = [...ed.querySelector('p').childNodes].find(n => n.nodeType === 3 && n.textContent.includes('更多内容'))
                  || [...ed.querySelectorAll('b')].at(-1)
                if (node && node.nodeType === 3) {
                  const r3 = document.createRange()
                  const off = node.textContent.indexOf('更多') + 1
                  r3.setStart(node, off); r3.setEnd(node, off)
                  select(r3)
                  press(ed, 'KeyV', 'v')
                  await sleep(200)
                  o.collapsedHtml = ed.innerHTML.slice(0, 220)
                }
                await sleep(1000) // debounced save lands
                const fresh = await window.api.tasks.get(task.id)
                o.taskPersisted = (fresh.note_html || '').includes('普通文字呀') &&
                  /<(b|strong)|font-weight:\s*(700|bold)|class="[^"]*bold/.test(fresh.note_html || '')
                window.__todoDebug.state.selectedTaskId = null
              }

              // ---- 2) the note side panel (NoteDetail) ----
              window.__todoDebug.switchMode('note')
              await sleep(600)
              const n1 = await window.api.notes.create({ title: '格式刷甲', content: '', color: 'blue' })
              await window.api.notes.update(n1.id, { content: '<p><i>斜体源</i>普通文本啊 目标词</p>' })
              window.__todoDebug.state.notes = await window.api.notes.list({})
              window.__todoDebug.state.selectedNoteId = n1.id
              await sleep(800)
              const nd = document.querySelector('.nd-content')
              o.noteDetailFound = !!nd
              o.noteMode = window.__todoDebug.state.mode
              if (nd) {
                nd.innerHTML = '<p><i>斜体源</i>普通文本啊 目标词</p>'
                const i = nd.querySelector('i')
                const r4 = document.createRange(); r4.selectNodeContents(i)
                select(r4)
                press(nd, 'KeyC', 'ç')
                await sleep(150)
                const plain = [...nd.querySelector('p').childNodes].find(n => n.nodeType === 3 && n.textContent.includes('普通文本啊'))
                const r5 = document.createRange()
                r5.setStart(plain, 0); r5.setEnd(plain, 5)
                select(r5)
                press(nd, 'KeyV', 'v')
                await sleep(1100)
                const fresh = await window.api.notes.get(n1.id)
                o.noteDetailPersisted = /<(i|em)|font-style:\s*italic/.test(fresh.content || '')
                window.__todoDebug.state.selectedNoteId = null
              }

              // ---- 3) the sticky popup (NotePopup) ----
              const n2 = await window.api.notes.create({ title: '格式刷乙', content: '', color: 'pink' })
              await window.api.notes.update(n2.id, { content: '<p><b><i>粗斜体</i></b>普通内容呀 目标词</p>' })
              window.__todoDebug.state.notes = await window.api.notes.list({})
              window.__todoDebug.state.notePopupId = n2.id
              await sleep(800)
              const sp = document.querySelector('.sp-content')
              o.popupFound = !!sp
              if (sp) {
                sp.innerHTML = '<p><b><i>粗斜体</i></b>普通内容呀 目标词</p>'
                const src = sp.querySelector('b i') || sp.querySelector('b')
                const r6 = document.createRange(); r6.selectNodeContents(src)
                select(r6)
                press(sp, 'KeyC', 'ç')
                await sleep(150)
                const plain = [...sp.querySelector('p').childNodes].find(n => n.nodeType === 3 && n.textContent.includes('普通内容呀'))
                const r7 = document.createRange()
                r7.setStart(plain, 0); r7.setEnd(plain, 5)
                select(r7)
                press(sp, 'KeyV', 'v')
                await sleep(1100)
                const fresh = await window.api.notes.get(n2.id)
                o.popupPersisted = /<(b|strong)[^>]*>(?:<i|<em)|font-weight:\s*(700|bold)/.test(fresh.content || '')
                o.popupHtml = (fresh.content || '').slice(0, 200)
                window.__todoDebug.state.notePopupId = null
              }
              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'paint.json'), String(out))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'paint.json'), 'FAIL:' + (e?.message || e)) }
        }
        // round-8 probe: important add, recurrence chain, Morandi cards,
        // weather icons/precip, dark focus card, theme cycle, dock hide
        if (process.env.TODOMENU_R8) {
          try {
            // ---- data-level checks in the main process ----
            const r8 = {}
            // a) important add bar sets importance
            const t8 = db.createTask({ subject: 'R8 重要页新增验证', importance: 'important' })
            r8.importantFlagged = t8.importance === 'important'
            db.deleteTask(t8.id)
            // b) recurrence chain through the REAL renderer flow
            const rec = { type: 'daily', interval: 1, weekdays: null }
            const t8r = db.createTask({ subject: 'R8 重复链验证', importance: 'important', due_date: '2026-11-28', recurrence_json: JSON.stringify(rec) })
            r8.derived = await mainWindow.webContents.executeJavaScript(`(async () => {
              const t = await window.api.tasks.get('${t8r.id}')
              await window.api.tasks.update('${t8r.id}', { status: 'completed', completed_at: new Date().toISOString() })
              const next = await window.api.tasks.completeTask('${t8r.id}')
              return JSON.stringify(next ? { rec: !!next.recurrence_json, imp: next.importance, due: next.due_date } : null)
            })()`, true)
            r8.derived = JSON.parse(r8.derived)
            const derivedRow = db.querySmartList('important', {}).find((x) => x.subject === 'R8 重复链验证' && x.id !== t8r.id)
            r8.derivedInDb = derivedRow ? { rec: !!derivedRow.recurrence_json, imp: derivedRow.importance } : null
            if (derivedRow) db.deleteTask(derivedRow.id)
            db.deleteTask(t8r.id)

            // ---- renderer-level checks ----
            r8.renderer = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              // c) Morandi cards
              window.__todoDebug.switchMode('todo')
              await sleep(600)
              const card = document.querySelector('.task-card')
              if (card) {
                const cs = getComputedStyle(card)
                o.cardBorder = cs.borderTopColor
                o.cardGrad = cs.backgroundImage.includes('to right top') || cs.backgroundImage.includes('to top right')
                o.cardTint = card.style.getPropertyValue('--card-tint')
                o.tintIsRed = /229,\\s*72,\\s*77|216,\\s*79,\\s*53/.test(o.cardTint)
              }
              // d) weather: switch to 7-day, check the axis label rich styles
              window.__todoDebug.openView('smart', 'myday')
              await sleep(500)
              o.wx = {
                panel: !!document.querySelector('.wx'),
                loading: !!document.querySelector('.wx-loading'),
                chartEl: !!document.querySelector('.wx-chart'),
                chart: !!window.__wxChart,
                tabs: document.querySelectorAll('.wx-tab').length,
                empty: document.querySelector('.wx-empty')?.textContent?.trim() || null
              }
              const tab = [...document.querySelectorAll('.wx-tab')].find((b) => b.textContent.includes('7'))
              if (tab && window.__wxChart) {
                tab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
                await sleep(600)
                const opt = window.__wxChart.getOption()
                const al = opt.xAxis[0].axisLabel
                o.weekRichKeys = al.rich ? Object.keys(al.rich).filter((k) => k.startsWith('ic')).length : 0
                o.weekFormatter = typeof al.formatter === 'function'
                const bar = opt.series.find((x) => x.name === '降雨概率')
                o.precipColorFn = typeof (bar?.itemStyle?.color) === 'function'
                o.precipColors = bar ? [...new Set(bar.data.map((_, i) => {
                  try { return bar.itemStyle.color({ value: bar.data[i] }) } catch { return null }
                }))].slice(0, 3) : []
                // (stays on the 7-day view — the main process captures it)
              } else { o.weekRichKeys = 'no-chart' }
              return JSON.stringify(o)
            })()`, true)
            r8.renderer = JSON.parse(r8.renderer)
            // visual proof of the icon labels — the probe leaves the chart in
            // the 7-day view
            try {
              const wimg = await mainWindow.webContents.capturePage()
              fs.writeFileSync(path.join(shotDir, 'wx-week.png'), wimg.toPNG())
            } catch { /* cosmetic */ }

            // e) dark focus card + running sidebar card
            db.setSetting('theme', 'dark')
            broadcast('theme:changed', 'dark')
            await new Promise((r) => setTimeout(r, 500))
            r8.dark = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              // minimal card must use the dark gradient
              await window.__todoDebug.startFocus()
              await sleep(900)
              const compact = document.querySelector('.compact')
              o.focusGradDark = compact ? getComputedStyle(compact).backgroundImage.includes('27, 27, 50') : null
              await window.__todoDebug.exitFocus()
              await sleep(900)
              // start the timer → the sidebar card runs in dark mode
              await window.api.pomodoro.start()
              await sleep(800)
              const card = document.querySelector('.pomo-card')
              o.runningBgDark = card ? getComputedStyle(card).backgroundImage : null
              o.runningWashed = o.runningBgDark ? /255,\\s*233,\\s*230|ffe9e6/i.test(o.runningBgDark) : null
              await window.api.pomodoro.reset()
              await sleep(300)
              return JSON.stringify(o)
            })()`, true)
            r8.dark = JSON.parse(r8.dark)

            // f) theme cycle: light → dark → system
            r8.themeCycle = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              // theme button = the LAST icon button in the top bar (toggle · pin · theme)
              const btn = [...document.querySelectorAll('.top-btn')].at(-1)
              const read = () => window.__todoDebug.state.settings.theme ?? 'system'
              const before = read()
              btn.click(); await sleep(250)
              const one = read()
              btn.click(); await sleep(250)
              const two = read()
              btn.click(); await sleep(250)
              const three = read()
              const isMonitor = !!btn.querySelector('svg') && btn.getAttribute('title') !== null
              return JSON.stringify({ before, one, two, three, btnLabel: btn.getAttribute('title') })
            })()`, true)
            r8.themeCycle = JSON.parse(r8.themeCycle)

            // g) dock hide / show
            r8.dock = {}
            r8.dock.hideApi = await mainWindow.webContents.executeJavaScript('window.api.setDockHidden(true)', true)
            await new Promise((r) => setTimeout(r, 300))
            r8.dock.visibleAfterHide = app.dock.isVisible()
            r8.dock.showApi = await mainWindow.webContents.executeJavaScript('window.api.setDockHidden(false)', true)
            await new Promise((r) => setTimeout(r, 300))
            r8.dock.visibleAfterShow = app.dock.isVisible()

            // h) round-9: copy keeps line breaks; note selection styles
            r8.copy = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              // note cards and the sticky popup need the note list → note mode
              window.__todoDebug.switchMode('note')
              await sleep(800)
              const n = await window.api.notes.create({ title: '复制换行验证', content: '', color: 'green' })
              await window.api.notes.update(n.id, { content: '<p>185号<br>默认用户名： root<br>登录密码： abc</p>' })
              // legacy flat preview (pre-fix rows look like this)
              await window.api.notes.update(n.id, { preview: '185号 默认用户名： root 登录密码： abc' })
              window.__todoDebug.state.notes = await window.api.notes.list({})
              // open the sticky popup and press ITS copy button — the real path
              window.__todoDebug.state.notePopupId = n.id
              await sleep(700)
              const btn = document.querySelector('.sp-copy')
              btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
              const ok = !!btn
              await sleep(300)
              const toastShown = document.body.innerText.includes('便签已复制到剪贴板')
              const toastText = document.querySelector('.toast-wrap')?.innerText || ''
              // close the popup so it does not overlay the card list
              window.__todoDebug.state.notePopupId = null
              await sleep(300)
              // the selected card styles — note cards render in NOTE mode
              window.__todoDebug.switchMode('note')
              await sleep(900)
              window.__todoDebug.state.notes = await window.api.notes.list({})
              window.__todoDebug.state.selectedNoteId = n.id
              await sleep(700)
              try {
                const simg = await mainWindow.webContents.capturePage()
                fs.writeFileSync(path.join(shotDir, 'note-selected.png'), simg.toPNG())
              } catch { /* cosmetic */ }
              const card = document.querySelector('.note-card.selected')
              const o = {
                copyOk: ok,
                toastShown,
                toastText: toastText.slice(0, 40),
                selectedFound: !!card
              }
              if (card) {
                const cs = getComputedStyle(card)
                o.selectedShadow = cs.boxShadow.includes('63, 109, 246')
                const before = getComputedStyle(card, '::before')
                o.zebra = (before.backgroundImage || '').includes('repeating-linear-gradient')
                o.zebraRegion = (before.height === '12px' && before.top === '0px')
              }
              window.__todoDebug.state.selectedNoteId = null
              return JSON.stringify(o)
            })()`, true)
            r8.copy = JSON.parse(r8.copy)
            // the copied TEXT must carry \n — read the clipboard in main
            const { clipboard } = require('electron')
            r8.copyTextHasNewlines = clipboard.readText().includes('\n')
            r8.copyText = clipboard.readText().slice(0, 60)

            // i) the derivation toast carries a working 停止重复 action
            r8.stopRepeat = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('todo')
              await sleep(700)
              const rec = JSON.stringify({ type: 'daily', interval: 1, weekdays: null })
              const src = await window.api.tasks.create({ subject: 'R9 停止重复验证', importance: 'important', due_date: '2026-11-28', recurrence_json: rec })
              window.__todoDebug.state.tasks = await window.api.tasks.smart('important', { include_completed: 1 })
              await sleep(400)
              // find the row and click ITS check button
              const row = [...document.querySelectorAll('.task-card')]
                .find((c) => c.textContent.includes('R9 停止重复验证'))
              row?.querySelector('.check')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
              await sleep(900)
              const toastText = document.querySelector('.toast-wrap')?.innerText || ''
              const btn = [...document.querySelectorAll('.toast-undo')]
                .find((b) => b.textContent.includes('停止重复'))
              btn?.click()
              await sleep(900)
              const after = await window.api.tasks.get(src.id)
              const next = await window.api.tasks.smart('important', { include_completed: 1 })
              const derived = next.find((x) => x.subject === 'R9 停止重复验证' && x.id !== src.id)
              const o = {
                toastHasRule: toastText.includes('已按「每天」生成下一轮'),
                toastHasHint: toastText.includes('不需要后续轮次'),
                actionFound: !!btn,
                srcRecCleared: after ? after.recurrence_json === null : null,
                derivedRecCleared: derived ? derived.recurrence_json === null : null
              }
              if (derived) await window.api.tasks.remove(derived.id)
              await window.api.tasks.remove(src.id)
              return JSON.stringify(o)
            })()`, true)
            r8.stopRepeat = JSON.parse(r8.stopRepeat)

            db.setSetting('theme', 'system')
            fs.writeFileSync(path.join(shotDir, 'r8.json'), JSON.stringify(r8, null, 2))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'r8.json'), 'FAIL:' + (e?.message || e)) }
        }
        // ---- v2.4.13 review: the sticky popup (drag / close / panel sync) ----
        if (process.env.TODOMENU_V24) {
          try {
            const v24 = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              const st = window.__todoDebug.state
              window.__todoDebug.switchMode('note')
              await sleep(800)
              const id = st.notes[0].id
              st.selectedNoteId = id          // the right-hand panel
              await sleep(500)
              st.notePopupId = id             // the sticky popup
              await sleep(600)

              const pop = document.querySelector('.sticky-pop')
              o.popupFound = !!pop
              if (pop) {
                const region = (sel) => {
                  const el = document.querySelector(sel)
                  return el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : null
                }
                // the sticky must stay out of the window's drag regions
                o.popupRegion = region('.sticky-pop')
                o.barRegion = region('.sp-bar')
                o.closeRegion = region('.sp-close')
                // a sticky that overlaps the window's top band takes the
                // chrome out of the drag region — otherwise the window
                // would swallow the sticky's clicks
                o.onChromeClass = document.documentElement.classList.contains('sticky-on-chrome')
                o.topbarRegion = region('.topbar')
                const cp = document.querySelector('.sp-copy')
                const cpIco = cp?.querySelector('svg')
                o.copyTitle = cp ? cp.getAttribute('title') : null
                o.copyHasSvg = !!cpIco
                o.copyIconH = cpIco ? Math.round(cpIco.getBoundingClientRect().height) : null
                o.delIconH = document.querySelector('.sp-del svg')
                  ? Math.round(document.querySelector('.sp-del svg').getBoundingClientRect().height) : null
              }

              // --- an edit in the popup must reach the right panel ---
              const panel = document.querySelector('.nd-content')
              const ed = document.querySelector('.sp-content')
              o.panelBefore = panel ? panel.textContent.trim().slice(0, 30) : null
              if (ed) {
                ed.innerHTML = '<p>POPUP-EDIT-MARKER</p>'
                ed.dispatchEvent(new InputEvent('input', { bubbles: true }))
              }
              await sleep(1400)
              o.panelSynced = !!(panel && panel.textContent.includes('POPUP-EDIT-MARKER'))

              // --- closing the popup flushes the pending edit at once ---
              if (ed) {
                ed.innerHTML = '<p>CLOSE-FLUSH-MARKER</p>'
                ed.dispatchEvent(new InputEvent('input', { bubbles: true }))
              }
              document.querySelector('.sp-close')?.click()
              await sleep(600)
              const row = st.notes.find(n => n.id === id)
              o.closeFlushed = !!(row && (row.content || '').includes('CLOSE-FLUSH-MARKER'))
              o.popupClosed = st.notePopupId === null
              o.onChromeClassCleared = !document.documentElement.classList.contains('sticky-on-chrome')
              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'v24.json'), String(v24))

            // park the sticky against the top edge with REAL mouse input and
            // check that the window's chrome leaves the drag region there
            const st2 = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const st = window.__todoDebug.state
              st.notePopupId = st.notes[0].id
              await sleep(700)
              const r = document.querySelector('.sp-bar').getBoundingClientRect()
              return JSON.stringify({ x: Math.round(r.x + 30), y: Math.round(r.y + r.height / 2) })
            })()`, true)
            const barAt = JSON.parse(st2)
            const winBefore = mainWindow.getPosition()
            mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x: barAt.x, y: barAt.y })
            mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x: barAt.x, y: barAt.y, button: 'left', clickCount: 1 })
            mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x: barAt.x, y: Math.max(2, barAt.y - 400) })
            await new Promise((r) => setTimeout(r, 300))
            mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x: barAt.x, y: Math.max(2, barAt.y - 400), button: 'left', clickCount: 1 })
            await new Promise((r) => setTimeout(r, 500))
            const v24b = JSON.parse(await mainWindow.webContents.executeJavaScript(`(() => {
              const g = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : null }
              const r = document.querySelector('.sticky-pop')?.getBoundingClientRect()
              return JSON.stringify({
                stickyY: r ? Math.round(r.y) : null,
                onChrome: document.documentElement.classList.contains('sticky-on-chrome'),
                topbarRegion: g('.topbar'),
                popupRegion: g('.sticky-pop')
              })
            })()`, true))
            v24b.windowMoved = mainWindow.getPosition()[0] !== winBefore[0] || mainWindow.getPosition()[1] !== winBefore[1]
            fs.writeFileSync(path.join(shotDir, 'v24b.json'), JSON.stringify(v24b))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'v24b.json'), 'FAIL:' + (e?.message || e)) }
        }
        // ---- 「我的一天」 carry-over: an unfinished task planned for an
        //      earlier day stays in today's list and is marked 顺延 ----
        // ---- what does the clipboard actually carry? ----
        // ---- the note editor tools (toolbar, shortcuts, copy, images) ----
        if (process.env.TODOMENU_V44) {
          try {
            const v44 = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              window.__todoDebug.switchMode('note')
              await sleep(800)
              const id = window.__todoDebug.state.notes[0].id
              window.__todoDebug.state.selectedNoteId = id
              await sleep(700)
              const ed = document.querySelector('.nd-content')
              if (!ed) return JSON.stringify({ error: 'no editor' })

              // --- the toolbar ---
              o.toolbar = [...document.querySelectorAll('.rt-toolbar .rt-btn')].map(b => b.getAttribute('aria-label'))
              o.colorButton = !!document.querySelector('.rt-color-btn')

              const selectAll = () => {
                const r = document.createRange()
                r.selectNodeContents(ed)
                const s = getSelection(); s.removeAllRanges(); s.addRange(r)
              }
              const key = (code, opts = {}) => ed.dispatchEvent(new KeyboardEvent('keydown', {
                key: code, code, bubbles: true, cancelable: true, metaKey: true, ...opts
              }))

              // --- bold via ⌘B ---
              ed.innerHTML = '<p>加粗测试</p>'
              await sleep(150)
              ed.focus(); selectAll()
              key('KeyB')
              await sleep(200)
              o.bold = /<(b|strong)|font-weight/i.test(ed.innerHTML)

              // --- strike-through via ⌘T ---
              ed.innerHTML = '<p>删除线测试</p>'
              await sleep(150)
              ed.focus(); selectAll()
              key('KeyT')
              await sleep(200)
              o.strike = /<(s|strike|del)|line-through/i.test(ed.innerHTML)

              // --- underline via ⌘U ---
              ed.innerHTML = '<p>下划线测试</p>'
              await sleep(150)
              ed.focus(); selectAll()
              key('KeyU')
              await sleep(200)
              o.underline = /<u[\s>]|text-decoration/i.test(ed.innerHTML)

              // --- the font size via ⌘+ / ⌘- ---
              ed.innerHTML = '<p>字号测试</p>'
              await sleep(150)
              ed.focus(); selectAll()
              key('Equal')
              await sleep(200)
              o.fontLarger = /font-size/i.test(ed.innerHTML)
              const bigger = ed.innerHTML
              ed.focus(); selectAll()
              key('Minus')
              await sleep(200)
              o.fontSmaller = /font-size/i.test(ed.innerHTML)
              o.fontChanged = bigger !== ed.innerHTML

              // --- the font colour (the palette) ---
              ed.innerHTML = '<p>颜色测试</p>'
              await sleep(150)
              document.querySelector('.rt-color-btn')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(250)
              o.paletteOpen = !!document.querySelector('.rt-color-pop')
              const swatch = document.querySelector('.rt-swatch')
              ed.focus(); selectAll()
              swatch?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(250)
              o.color = /color/i.test(ed.innerHTML)

              // --- the clipboard: the note's own line structure ---
              ed.innerHTML = '<p>A<br>B</p><p><br></p><p>C</p>'
              await sleep(200)
              ed.focus(); selectAll()
              const dt = new DataTransfer()
              ed.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }))
              o.copyText = dt.getData('text/plain')

              // --- the image: select → grip, double click → preview ---
              ed.innerHTML = '<p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="60" height="60"></p>'
              await sleep(250)
              const img = ed.querySelector('img')
              img.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(250)
              o.gripVisible = !!document.querySelector('.img-grip')
              o.imgSelected = !!ed.querySelector('img.img-selected')
              img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
              await sleep(350)
              o.lightboxOpen = !!document.querySelector('.lightbox')
              o.lightboxCloseBtn = !!document.querySelector('.lb-close')
              document.querySelector('.lb-close')?.click()
              await sleep(250)
              o.lightboxClosed = !document.querySelector('.lightbox')

              // --- the resize grip ---
              const grip = document.querySelector('.img-grip')
              o.imgWidthBefore = Math.round(img.getBoundingClientRect().width)
              grip?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }))
              window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 170, clientY: 100 }))
              window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 170, clientY: 100 }))
              await sleep(300)
              o.imgWidthAfter = Math.round(img.getBoundingClientRect().width)
              o.imgResized = o.imgWidthAfter > o.imgWidthBefore
              o.imgInlineWidth = img.style.width || null

              // --- the delete dialog of an UNTITLED note ---
              const bare = await window.api.notes.create({ title: '', content: '<p>没有标题的便签</p>', color: 'yellow' })
              await sleep(500)
              window.__todoDebug.state.selectedNoteId = bare.id
              await sleep(700)
              document.querySelector('.delete-btn')?.click()
              await sleep(600)
              o.deleteDialogMsg = document.querySelector('.dlg-msg')?.textContent.trim() || null
              document.querySelector('.dlg-actions .btn.ghost')?.click()
              await sleep(300)
              await window.api.notes.remove(bare.id)

              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'v44.json'), String(v44))
            // shots of the new toolbar, the colour palette and the lightbox
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('note')
              await sleep(700)
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0].id
              await sleep(700)
              const ed = document.querySelector('.nd-content')
              if (!ed) return 1
              ed.innerHTML = '<p>普通文字 <b>加粗</b> <i>斜体</i> <u>下划线</u> <s>删除线</s></p>' +
                '<p><span style="color:#d84f35">红色文字</span> · <span style="font-size:20px">大一号</span></p>' +
                '<p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="120" height="80"></p>'
              await sleep(400)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 500))
            let shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'editor-toolbar.png'), shot.toPNG())
            await mainWindow.webContents.executeJavaScript(
              "document.querySelector('.rt-color-btn')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))",
              true)
            await new Promise((r) => setTimeout(r, 500))
            shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'editor-color.png'), shot.toPNG())
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
              await sleep(200)
              const img = document.querySelector('.nd-content img')
              img?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
              await sleep(400)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 600))
            shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'editor-lightbox.png'), shot.toPNG())
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'v44.json'), 'FAIL:' + (e?.message || e)) }
        }
        // ---- v45: the colour palette, the resizable panel, the font size
        //      repeat, the shortcut isolation and the popup toolbar ----
        if (process.env.TODOMENU_V45) {
          try {
            const v45 = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              window.__todoDebug.switchMode('note')
              await sleep(800)
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0].id
              await sleep(700)
              const ed = document.querySelector('.nd-content')
              if (!ed) return JSON.stringify({ error: 'no editor' })

              // --- the palette must not run out of the panel ---
              const panel = document.querySelector('.detail-col')
              const anchor = document.querySelector('.rt-color-anchor')
              document.querySelector('.rt-color-btn')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(300)
              const pop = document.querySelector('.rt-color-pop')
              const pr = pop?.getBoundingClientRect()
              const ar = anchor?.getBoundingClientRect()
              const panelR = panel?.getBoundingClientRect()
              o.paletteOpen = !!pop
              o.paletteRightAligned = !!(pr && ar && Math.abs(pr.right - ar.right) < 2)
              o.paletteInsidePanel = !!(pr && panelR && pr.right <= panelR.right + 1 && pr.left >= panelR.left - 1)

              // --- the font size can be applied repeatedly ---
              ed.innerHTML = '<p>字号连续调整</p>'
              await sleep(200)
              // a realistic selection: the TEXT NODE inside the element
              const selectAll = () => {
                const styled = ed.querySelector('[style*="font-size"]')
                const target = styled?.firstChild || ed.firstChild
                if (!target) return
                const r = document.createRange(); r.selectNodeContents(target)
                const s = getSelection(); s.removeAllRanges(); s.addRange(r)
              }
              const key = (code) => ed.dispatchEvent(new KeyboardEvent('keydown', {
                key: code, code, bubbles: true, cancelable: true, metaKey: true
              }))
              // the size of the SELECTED text (not of the first styled element)
              const textSize = () => {
                const sel = getSelection()
                const n = sel?.anchorNode
                if (!n) return null
                const el = n.nodeType === 3 ? n.parentElement : n
                const v = parseFloat(getComputedStyle(el).fontSize)
                return Number.isFinite(v) ? v : null
              }
              ed.focus(); selectAll()
              key('Equal'); await sleep(250)
              const size1 = textSize()
              o.selKept1 = !!getSelection().rangeCount && !getSelection().isCollapsed
              key('Equal'); await sleep(250)          // no re-selection!
              const size2 = textSize()
              key('Minus'); await sleep(250)
              const size3 = textSize()
              o.sizeStep1 = size1
              o.sizeStep2 = size2
              o.sizeStep3 = size3
              o.sizeRepeatWorks = !!(size1 && size2 && size3 && size1 !== size2 && size2 !== size3)

              // --- ⌘B must not toggle the side panel ---
              const sidebarBefore = window.__todoDebug.state.sidebarOpen
              ed.innerHTML = '<p>加粗不关侧栏</p>'
              await sleep(200)
              ed.focus(); selectAll()
              key('KeyB'); await sleep(300)
              o.boldApplied = /<(b|strong)|font-weight/i.test(ed.innerHTML)
              o.sidebarUnchanged = window.__todoDebug.state.sidebarOpen === sidebarBefore

              // --- the popup toolbar: ordered list, note colour, reset ---
              st_notePopupId = window.__todoDebug.state.notes[0].id
              window.__todoDebug.state.notePopupId = st_notePopupId
              await sleep(700)
              const sp = document.querySelector('.sticky-pop')
              o.popupFound = !!sp
              o.popupToolbar = [...document.querySelectorAll('.sticky-pop .rt-btn')].map(b => b.getAttribute('aria-label')).filter(Boolean)
              o.popupListButtons = [...document.querySelectorAll('.sticky-pop .sp-fmt')].map(b => b.getAttribute('aria-label') || b.textContent.trim())
              o.popupHasOrderedList = o.popupListButtons.some(l => /有序|Ordered/i.test(l || ''))
              o.popupHasNoteColor = !!document.querySelector('.sticky-pop .rt-note-anchor')
              o.popupHasReset = [...document.querySelectorAll('.sticky-pop .rt-btn')].some(b => /重置样式|Reset the formatting/.test(b.getAttribute('aria-label') || ''))

              // --- the note colour changes the popup ---
              const before = window.__todoDebug.state.notes[0].color
              document.querySelector('.sticky-pop .rt-note-anchor .rt-color-btn')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(300)
              o.notePaletteOpen = !!document.querySelector('.sticky-pop .rt-note-swatch')
              const sw = document.querySelector('.sticky-pop .rt-note-swatch')
              sw?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(700)
              const after = window.__todoDebug.state.notes.find(n => n.id === st_notePopupId)?.color
              o.noteColorChanged = !!(after && after !== before)

              // --- the reset button clears the formatting ---
              const spEd = document.querySelector('.sp-content')
              if (spEd) {
                spEd.innerHTML = '<p><b>粗</b><span style="color:#ff0000">红</span></p>'
                await sleep(200)
                const r = document.createRange(); r.selectNodeContents(spEd)
                const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r)
                document.querySelector('.sticky-pop .rt-btn[aria-label="重置样式"]')
                  ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
                await sleep(500)
                // the reset asks first — the formatting is still there
                o.resetAsked = !!document.querySelector('.dlg-msg')
                o.resetNotAppliedYet = /<b>|<span[^>]*color/i.test(spEd.innerHTML)
                // confirm it
                const ok = [...document.querySelectorAll('.dlg-actions .btn')].find(b => !b.classList.contains('ghost'))
                ok?.click()
                await sleep(500)
                o.resetCleared = !/<b>|<span[^>]*color/i.test(spEd.innerHTML)
              }
              window.__todoDebug.state.notePopupId = null
              await sleep(200)

              // --- the panel is resizable ---
              o.panelWidthBefore = Math.round(panel?.getBoundingClientRect().width || 0)
              const grip = document.querySelector('.detail-grip')
              o.gripFound = !!grip
              const gr = grip?.getBoundingClientRect()
              grip?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: gr?.x + 3, clientY: gr?.y + 60 }))
              window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: (gr?.x + 3) - 80, clientY: gr?.y + 60 }))
              await sleep(200)
              window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: (gr?.x + 3) - 80, clientY: gr?.y + 60 }))
              await sleep(600)
              o.panelWidthAfter = Math.round(document.querySelector('.detail-col')?.getBoundingClientRect().width || 0)
              o.panelResized = o.panelWidthAfter > o.panelWidthBefore + 40
              o.widthPersisted = await window.api.settings.get('detailColWidth')
              // the panel must STAY open — the drag ends with a click that
              // would otherwise close it
              o.panelStillOpen = !!document.querySelector('.detail-col')

              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'v45.json'), String(v45))
            // shots: the sticky popup with the new toolbar, the wide panel
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('note')
              await sleep(700)
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0].id
              window.__todoDebug.state.notePopupId = window.__todoDebug.state.notes[0].id
              await sleep(800)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 700))
            let shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'popup-toolbar.png'), shot.toPNG())
            // a wider panel with the colour palette open
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.state.notePopupId = null
              await sleep(300)
              await window.api.settings.set('detailColWidth', 340)
              window.__todoDebug.state.settings = { ...window.__todoDebug.state.settings, detailColWidth: 340 }
              await sleep(500)
              document.querySelector('.rt-color-btn')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(400)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 700))
            shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'panel-wide.png'), shot.toPNG())
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'v45.json'), 'FAIL:' + (e?.message || e)) }
        }
        // ---- the image resize must NOT change the sticky's size ----
        // ---- v46: the list buttons, the reset confirmation, the image
        //      resize and the formula ----
        if (process.env.TODOMENU_V46) {
          try {
            const v46 = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              window.__todoDebug.switchMode('note')
              await sleep(800)
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0].id
              await sleep(800)

              // --- 1) the list buttons: no background, an active state ---
              const listBtns = [...document.querySelectorAll('.rt-toolbar .rt-btn')]
                .filter(b => /列表|List/i.test(b.getAttribute('aria-label') || ''))
              o.listCount = listBtns.length
              o.listBackgrounds = listBtns.map(b => getComputedStyle(b).backgroundColor)
              o.listHasSvg = listBtns.map(b => !!b.querySelector('svg'))
              const ordered = listBtns.find(b => /有序|Ordered/i.test(b.getAttribute('aria-label') || ''))
              o.orderedIcon = ordered ? ordered.innerHTML.slice(0, 60) : null

              // --- the active state while the caret is inside a list ---
              const ed = document.querySelector('.nd-content')
              ed.innerHTML = '<ul><li>列表项</li></ul>'
              await sleep(300)
              const r = document.createRange(); r.selectNodeContents(ed.querySelector('li'))
              const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r)
              document.dispatchEvent(new Event('selectionchange'))
              await sleep(300)
              const ul = listBtns.find(b => /无序|Unordered/i.test(b.getAttribute('aria-label') || ''))
              o.activeClass = ul ? ul.className : null
              o.activeBackground = ul ? getComputedStyle(ul).backgroundColor : null

              // --- 2) the reset asks first ---
              document.querySelector('.rt-btn[aria-label="重置样式"]')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(600)
              o.confirmShown = !!document.querySelector('.dlg-msg')
              o.confirmText = document.querySelector('.dlg-msg')?.textContent.trim().slice(0, 20) || null
              document.querySelector('.dlg-actions .btn.ghost')?.click()
              await sleep(300)

              // --- 3) the formula ---
              document.querySelector('.rt-btn[aria-label="数学公式"]')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(400)
              o.mathPopover = !!document.querySelector('.rt-math-pop')
              const mi = document.querySelector('.rt-math-input')
              if (mi) {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
                setter.call(mi, 'x^2 + y^2 = z^2')
                mi.dispatchEvent(new Event('input', { bubbles: true }))
                await sleep(400)
              }
              o.mathPreview = !!document.querySelector('.rt-math-preview .katex')
              document.querySelector('.rt-math-btn.primary')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(500)
              const mathEl = ed.querySelector('.math-tex')
              o.mathInserted = !!mathEl
              o.mathRendered = !!(mathEl?.querySelector('.katex'))
              o.mathTex = mathEl?.getAttribute('data-tex') || null
              o.mathInHtml = ed.innerHTML.includes('math-tex')
              // the plain text falls back to the source
              const { htmlToText } = await import('/@shared/rtf.js').catch(() => ({}))
              o.noteContentHasMath = (window.__todoDebug.state.notes[0].content || '').includes('math-tex')
              o.errors = (window.__errs || []).slice(0, 4)
              // the formula must survive the save (the debounce is 500ms)
              await sleep(1200)
              const saved = window.__todoDebug.state.notes.find(n => n.id === window.__todoDebug.state.selectedNoteId)
              o.savedHasMath = !!(saved?.content || '').includes('math-tex')
              o.savedHasTex = !!(saved?.content || '').includes('data-tex')
              // and the plain text preview falls back to the source
              const rows = await window.api.notes.list({ q: null })
              const row = rows.find(n => n.id === saved?.id)
              o.previewHasSource = !!(row?.preview || '').includes('x^2 + y^2 = z^2')
              o.preview = (row?.preview || '').slice(0, 80)
              o.editorIsElement = !!document.querySelector('.nd-content')
              o.mathTexValue = document.querySelector('.rt-math-input')?.value ?? null

              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'v46.json'), String(v46))
            // shots: the toolbar with the new buttons + the formula popover
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const ed = document.querySelector('.nd-content')
              if (!ed) return 1
              ed.innerHTML = '<p>公式示例</p>'
              ed.focus()
              const r = document.createRange()
              r.selectNodeContents(ed.querySelector('p'))
              const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r)
              document.querySelector('.rt-btn[aria-label="数学公式"]')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(400)
              const mi = document.querySelector('.rt-math-input')
              if (mi) {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
                setter.call(mi, 'E = mc^2')
                mi.dispatchEvent(new Event('input', { bubbles: true }))
              }
              await sleep(500)
              document.querySelector('.rt-math-btn.primary')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(600)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 600))
            let shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'toolbar.png'), shot.toPNG())
            await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              document.querySelector('.rt-btn[aria-label="数学公式"]')
                ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(400)
              const mi = document.querySelector('.rt-math-input')
              if (mi) {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
                setter.call(mi, '\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}')
                mi.dispatchEvent(new Event('input', { bubbles: true }))
              }
              await sleep(600)
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 600))
            shot = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'math.png'), shot.toPNG())
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'v46.json'), 'FAIL:' + (e?.message || e)) }
        }
        if (process.env.TODOMENU_IMG) {
          try {
            const img = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              window.__todoDebug.switchMode('note')
              await sleep(800)
              const id = window.__todoDebug.state.notes[0].id
              window.__todoDebug.state.notePopupId = id
              await sleep(800)
              const sp = document.querySelector('.sticky-pop')
              if (!sp) return JSON.stringify({ error: 'no popup' })
              const ed = document.querySelector('.sp-content')
              // a tall image in the note
              ed.innerHTML = '<p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="40" height="300"></p>'
              await sleep(400)
              const before = { w: Math.round(sp.getBoundingClientRect().width), h: Math.round(sp.getBoundingClientRect().height) }
              const imgEl = ed.querySelector('img')
              imgEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              await sleep(300)
              const grip = document.querySelector('.img-grip')
              o.grip = !!grip
              grip?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }))
              window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 100 }))
              await sleep(200)
              window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 200, clientY: 100 }))
              await sleep(400)
              const after = { w: Math.round(sp.getBoundingClientRect().width), h: Math.round(sp.getBoundingClientRect().height) }
              o.popupBefore = before
              o.popupAfter = after
              o.popupSizeChanged = !!(before.w !== after.w || before.h !== after.h)
              o.inlineStyle = sp.getAttribute('style')
              o.savedGeometry = JSON.stringify(await window.api.settings.get('noteWindows')?.[id] || null)
              o.stickyDom = sp.outerHTML.slice(0, 160)
              o.imgWidth = imgEl.style.width
              o.imgHeight = imgEl.style.height
              o.contentScrolls = ed.scrollHeight > ed.clientHeight
              window.__todoDebug.state.notePopupId = null
              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'img.json'), String(img))
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'img.json'), 'FAIL:' + (e?.message || e)) }
        }
        if (process.env.TODOMENU_CLIP) {
          try {
            const { clipboard } = require('electron')
            const clip = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('note')
              await sleep(700)
              const id = window.__todoDebug.state.notes[0].id
              await window.api.notes.copy(id)
              await sleep(400)
              return JSON.stringify({ id })
            })()`, true)
            const payload = JSON.parse(clip)
            const note = db.getNote(payload.id)
            fs.writeFileSync(path.join(shotDir, 'clip-source.html'), note.content || '')
            fs.writeFileSync(path.join(shotDir, 'clip-text.txt'), clipboard.readText())
            fs.writeFileSync(path.join(shotDir, 'clip-html.html'), clipboard.readHTML())
            fs.writeFileSync(path.join(shotDir, 'clip.rtf'), clipboard.readRTF())

            // what does a NATIVE selection copy (⌘C inside the editor) carry?
            const native = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('note')
              await sleep(700)
              window.__todoDebug.state.selectedNoteId = window.__todoDebug.state.notes[0].id
              await sleep(700)
              const ed = document.querySelector('.nd-content')
              if (!ed) return JSON.stringify({ error: 'no editor' })
              const html = '<p>A<br>B</p><p><br></p><p>C</p>'
              ed.innerHTML = html
              ed.focus()
              const range = document.createRange()
              range.selectNodeContents(ed)
              const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range)
              document.execCommand('copy')
              await sleep(300)
              return JSON.stringify({ selectionToString: sel.toString() })
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'clip-native.json'), String(native))
            fs.writeFileSync(path.join(shotDir, 'clip-native.txt'), clipboard.readText())
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'clip-error.txt'), 'FAIL:' + (e?.message || e)) }
        }
        if (process.env.TODOMENU_MYDAY) {
          try {
            const setup = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const ymd = (off) => { const d = new Date(); d.setDate(d.getDate() + off)
                return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0') }
              window.__todoDebug.switchMode('todo')
              await sleep(300)
              window.__todoDebug.openView('smart', 'myday')
              await sleep(400)
              const mk = async (subject, myDay, pos) => {
                const t = await window.api.tasks.create({ subject, my_day_date: myDay })
                await window.api.tasks.update(t.id, { position: pos })
                return t
              }
              const t1 = await mk('MYDAY-TODAY', ymd(0), 1)
              const t2 = await mk('MYDAY-YESTERDAY', ymd(-1), 2)
              const t3 = await mk('MYDAY-OLDER', ymd(-3), 3)
              const t4 = await mk('MYDAY-DONE-YESTERDAY', ymd(-1), 4)
              await window.api.tasks.update(t4.id, { status: 'completed', completed_at: new Date().toISOString() })
              await sleep(500)
              return JSON.stringify([t1.id, t2.id, t3.id, t4.id])
            })()`, true)
            await new Promise((r) => setTimeout(r, 900))
            const mydayImg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'myday.png'), mydayImg.toPNG())
            const myday = await mainWindow.webContents.executeJavaScript(`(async () => {
              const o = {}
              const ids = ${JSON.stringify(setup)}
              const list = async () => (await window.api.tasks.smart('myday', { sort_type: 'position', sort_dir: 'asc', include_completed: 1 }))
                .map(t => t.subject)
              o.withCarryOver = await list()
              o.countWithCarryOver = (await window.api.overview()).myday
              await window.api.settings.set('mydayCarryOver', false)
              o.withoutCarryOver = await list()
              o.countWithoutCarryOver = (await window.api.overview()).myday
              await window.api.settings.set('mydayCarryOver', true)
              o.restored = await list()
              // the card marker — it says how many days the task is late
              const rows = [...document.querySelectorAll('.task-card')]
              const row = rows.find(r => (r.textContent || '').includes('MYDAY-YESTERDAY'))
              o.carryChip = !!(row && row.querySelector('.carry-chip'))
              o.todayRowHasChip = !!(rows.find(r => (r.textContent || '').includes('MYDAY-TODAY'))?.querySelector('.carry-chip'))
              o.carryChipText = row?.querySelector('.carry-chip')?.textContent.trim() || null
              const olderRow = rows.find(r => (r.textContent || '').includes('MYDAY-OLDER'))
              o.carryChipTextOlder = olderRow?.querySelector('.carry-chip')?.textContent.trim() || null
              for (const id of ids) await window.api.tasks.remove(id)
              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'myday.json'), String(myday))
            // shot the new settings switch
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.settingsOpen = true", true)
            await new Promise((r) => setTimeout(r, 700))
            await mainWindow.webContents.executeJavaScript(
              "[...document.querySelectorAll('.side-tab')].find(el => el.textContent.includes('通用'))?.click()",
              true)
            await new Promise((r) => setTimeout(r, 600))
            const simg = await mainWindow.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'settings-general.png'), simg.toPNG())
            await mainWindow.webContents.executeJavaScript(
              "window.__todoDebug.state.settingsOpen = false", true)
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'myday.json'), 'FAIL:' + (e?.message || e)) }
        }
        if (process.env.TODOMENU_QV24) {
          try {
            showQuickPanel(true)
            await new Promise((r) => setTimeout(r, 1600))
            const qw = BrowserWindow.getAllWindows().find((w) => w !== mainWindow)
            // shoot the deadline picker
            await qw.webContents.executeJavaScript("document.querySelector('.qdue-btn')?.click()", true)
            await new Promise((r) => setTimeout(r, 500))
            const qi = await qw.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'quick-due.png'), qi.toPNG())
            const q24 = await qw.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const o = {}
              const ymd = (off) => { const d = new Date(); d.setDate(d.getDate() + off)
                return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0') }
              const setVal = (el, v) => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
                setter.call(el, v)
                el.dispatchEvent(new Event('input', { bubbles: true }))
              }
              const all = async () => await window.api.tasks.smart('all', { sort_type: 'position', sort_dir: 'asc', include_completed: 0 })
              const input = document.querySelector('.qinput')
              const lastToast = () => { const l = [...document.querySelectorAll('.qtoast')]; return l.length ? l[l.length-1].textContent.trim() : null }
              try {
              // 1) a to-do without a deadline → due today, no reminder
              setVal(input, 'PROBE-NO-DATE')
              await sleep(150)
              document.querySelector('.qadd-btn').click()
              await sleep(800)
              o.toast1 = lastToast()
              const t1 = (await all()).find(t => t.subject === 'PROBE-NO-DATE')
              o.defaultDue = t1?.due_date || null
              o.defaultIsToday = t1?.due_date === ymd(0)
              o.defaultNoReminder = !t1?.reminder_date
              o.defaultMyDayDate = t1?.my_day_date || null
              const myday = await window.api.tasks.smart('myday', { sort_type: 'position', sort_dir: 'asc', include_completed: 1 })
              o.inMyDay = myday.some(t => t.subject === 'PROBE-NO-DATE')
              o.myDayFirst = myday[0]?.subject || null
              } catch (e) { o.step1 = String(e && e.message || e) }

              try {
              // 2) the deadline picker → tomorrow at 15:30
              document.querySelector('.qdue-btn')?.click()
              await sleep(300)
              o.popoverOpen = !!document.querySelector('.qdue-pop')
              const dateIn = document.querySelector('.qd-input[type=date]')
              const timeIn = document.querySelector('.qd-input[type=time]')
              o.hasDateField = !!dateIn
              o.hasTimeField = !!timeIn
              setVal(dateIn, ymd(1))
              setVal(timeIn, '15:30')
              await sleep(200)
              setVal(input, 'PROBE-PICKED')
              await sleep(150)
              document.querySelector('.qadd-btn').click()
              await sleep(800)
              const t2 = (await all()).find(t => t.subject === 'PROBE-PICKED')
              o.pickedDue = t2?.due_date || null
              o.pickedIsTomorrow = t2?.due_date === ymd(1)
              o.pickedReminder = t2?.reminder_date || null
              o.pickedHasTime = t2?.due_has_time
              o.reminderAt1530 = t2?.reminder_date ? new Date(t2.reminder_date).getHours() + ':' + new Date(t2.reminder_date).getMinutes() : null
              o.pickedMyDayDate = t2?.my_day_date || null
              const myday2 = await window.api.tasks.smart('myday', { sort_type: 'position', sort_dir: 'asc', include_completed: 1 })
              o.tomorrowNotInMyDay = !myday2.some(t => t.subject === 'PROBE-PICKED')
              o.toast2 = lastToast()
              } catch (e) { o.step2 = String(e && e.message || e) }

              try {
              // 3) a note → a toast without a deadline, and no due button
              document.querySelectorAll('.qk-btn')[1].click()
              await sleep(300)
              o.dueBtnHiddenForNote = !document.querySelector('.qdue-btn')
              setVal(input, 'PROBE-NOTE')
              await sleep(150)
              document.querySelector('.qadd-btn').click()
              await sleep(800)
              o.noteToast = lastToast()
              const notes = await window.api.notes.list({ q: null })
              o.noteCreated = notes.some(n => (n.title || '').includes('PROBE-NOTE'))
              } catch (e) { o.step3 = String(e && e.message || e) }
              try {
              // 3b) the user's own wording: "今天内完成鸿蒙试卷出卷"
              document.querySelectorAll('.qk-btn')[0].click()
              await sleep(250)
              setVal(document.querySelector('.qinput'), '今天内完成鸿蒙试卷出卷')
              await sleep(250)
              document.querySelector('.qadd-btn').click()
              await sleep(800)
              const t3 = (await all()).find(t => t.subject === '今天内完成鸿蒙试卷出卷')
              o.nlpSubject = t3?.subject || null
              o.nlpDue = t3?.due_date || null
              o.nlpDueIsToday = t3?.due_date === ymd(0)
              o.nlpMyDay = t3?.my_day_date || null
              const myday3 = await window.api.tasks.smart('myday', { sort_type: 'position', sort_dir: 'asc', include_completed: 1 })
              o.nlpInMyDay = myday3.some(t => t.subject === '今天内完成鸿蒙试卷出卷')
              } catch (e) { o.step3b = String(e && e.message || e) }
              try {
              // 4) the task captured from the panel must lead the planned list
              const rows = [...document.querySelectorAll('.qtask-title')].map(e => e.textContent.trim())
              o.plannedOrder = rows.slice(0, 6)
              // the newest capture leads the list
              o.newTaskFirst = rows[0] === '今天内完成鸿蒙试卷出卷'
              } catch (e) { o.step4 = String(e && e.message || e) }
              return JSON.stringify(o)
            })()`, true)
            fs.writeFileSync(path.join(shotDir, 'qv24.json'), String(q24))
            // shoot the "created" toast
            await qw.webContents.executeJavaScript(`(() => {
              const el = document.querySelector('.qinput')
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
              setter.call(el, 'TOAST-SHOT')
              el.dispatchEvent(new Event('input', { bubbles: true }))
              return 1
            })()`, true)
            await new Promise((r) => setTimeout(r, 250))
            await qw.webContents.executeJavaScript("document.querySelector('.qadd-btn').click()", true)
            await new Promise((r) => setTimeout(r, 450))
            const ts = await qw.webContents.capturePage()
            fs.writeFileSync(path.join(shotDir, 'quick-toast.png'), ts.toPNG())
          } catch (e) { fs.writeFileSync(path.join(shotDir, 'qv24.json'), 'FAIL:' + (e?.message || e)) }
        }
        // ---- v47: markdown input, paste conversion, the note document ----
        if (process.env.TODOMENU_MD) {
          const wc = mainWindow.webContents
          const js = (code) => wc.executeJavaScript(code, true)
          const pause = (ms) => new Promise((r) => setTimeout(r, ms))
          /** type like a keyboard would: a key the page leaves unhandled gets the
           *  browser's own action emulated (synthetic events run none of them) */
          const keys = []
          const trace = async (ch) => {
            if (!process.env.TODOMENU_KEYS) return
            keys.push(`${JSON.stringify(ch)} ` + await js(`(() => {
              const a = document.activeElement
              const s = getSelection()
              const n = s.anchorNode
              return JSON.stringify({
                active: a ? a.className : null,
                at: n ? (n.nodeType === 3 ? '#text(' + JSON.stringify(n.data.slice(-8)) + ')' : n.nodeName) + '@' + s.anchorOffset : null,
                tail: (document.querySelector('.nd-content')?.innerHTML || '').replace(/\\u200B/g, '').slice(-90)
              })
            })()`))
          }
          const type = async (text) => {
            for (const ch of text) {
              // the key reaches the page asynchronously: wait before asking
              // whether its handler consumed it
              if (ch === '\n') {
                wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
                wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
                await pause(25)
                if (!(await js('window.__kdPrevented === true'))) await js("document.execCommand('insertParagraph')")
                await pause(20)
                await trace(ch)
              } else if (ch === ' ') {
                wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
                wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
                await pause(25)
                if (!(await js('window.__kdPrevented === true'))) wc.sendInputEvent({ type: 'char', keyCode: ' ' })
                await pause(20)
                await trace(ch)
              } else if (ch === '\t') {
                wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
                wc.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
              } else {
                wc.sendInputEvent({ type: 'char', keyCode: ch })
                await pause(12)
                await trace(ch)
              }
            }
          }
          const html = (sel) => js(`(document.querySelector(${JSON.stringify(sel)})?.innerHTML || '').replace(/\\u200B/g, '')`)
          const caretEnd = (sel) => js(`(() => {
            const ed = document.querySelector(${JSON.stringify(sel)})
            ed.focus()
            const r = document.createRange()
            r.selectNodeContents(ed)
            r.collapse(false)
            const sel = getSelection()
            sel.removeAllRanges()
            sel.addRange(r)
            return 1
          })()`)
          const shot = async (name) => {
            const img = await wc.capturePage()
            fs.writeFileSync(path.join(shotDir, name), img.toPNG())
          }
          try {
            const o = {}
            const only = process.env.TODOMENU_MD_ONLY
            o.setup = JSON.parse(await js(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__kdPrevented = false
              window.addEventListener('keydown', (e) => { window.__kdPrevented = e.defaultPrevented }, false)
              window.__todoDebug.switchMode('note')
              await sleep(700)
              const n = await window.api.notes.create({ title: 'PROBE-MD', content: '' })
              await sleep(400)
              window.__todoDebug.state.selectedNoteId = n.id
              await sleep(900)
              const ed = document.querySelector('.nd-content')
              if (!ed) return JSON.stringify({ error: 'no editor' })
              ed.focus()
              const r = document.createRange()
              r.selectNodeContents(ed)
              r.collapse(true)
              const sel = getSelection()
              sel.removeAllRanges()
              sel.addRange(r)
              return JSON.stringify({ id: n.id, html: ed.innerHTML })
            })()`))
            const step = async (name, text) => { await type(text); await pause(160); o[name] = await html('.nd-content'); if (keys.length) { o.keys = o.keys || {}; o.keys[name] = keys.splice(0) } }
            await step('h1', '# 标题一')
            await step('ul', '\n- 一项\n二项\n\n')
            await step('ol', '1. 第一\n第二\n\n')
            await step('task', '- [ ] 买牛奶\n买面包\n\n')
            if (only === 'task') {
              fs.writeFileSync(path.join(shotDir, 'md.json'), JSON.stringify(o, null, 2))
              throw new Error('PROBE-STOP')
            }
            await step('quote', '> 引用一\n引用二\n\n')
            await step('pre', '```\ndef f():\n\treturn 1\n\n')
            await step('rule', '---\n')
            await step('inline', '**粗体** *斜体* ~~删除~~ ==高亮== 和 [链接](https://example.com)\n')
            await step('math', '公式 $x^2$ 结束，价格是 $5 和 $10。\n')
            await step('escape', '转义：\\*原样\\* 与 \\#井号\n')
            await type('**撤销我**')
            await pause(200)
            o.beforeUndo = await html('.nd-content')
            await js("document.execCommand('undo')")
            await pause(200)
            o.afterUndo = (await html('.nd-content')).slice(-60)
            o.undoCaret = await js(`(() => { const s = getSelection(); const n = s.anchorNode; const path = []; let el = n.nodeType === 3 ? n.parentNode : n; while (el && el !== document.body) { path.unshift(el.nodeName); el = el.parentElement } return JSON.stringify({ n: n ? (n.nodeType === 3 ? '#text(' + JSON.stringify(n.data.slice(-10)) + ')' : n.nodeName) : null, a: s.anchorOffset, f: s.focusOffset, collapsed: s.isCollapsed, path: path.join('>') }) })()`)
            await pause(700)
            await type('\n')
            // $$ + Enter opens the formula editor for a display formula
            await type('$$')
            await pause(100)
            await type('\n')
            await pause(500)
            o.mathPopover = await js("!!document.querySelector('.rt-math-pop')")
            await js(`(() => {
              const mi = document.querySelector('.rt-math-input')
              if (!mi) return 1
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
              setter.call(mi, '\\\\int_0^1 x^2\\\\,dx = \\\\frac{1}{3}')
              mi.dispatchEvent(new Event('input', { bubbles: true }))
              return 1
            })()`)
            await pause(600)
            await shot('md-math.png')
            await js("document.querySelector('.rt-math-btn.primary')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))")
            await pause(600)
            o.keys = o.keys || {}
            o.keys.display = keys.splice(0)
            o.displayHtml = (await html('.nd-content')).replace(/<span class="katex"[\s\S]*?<\/span><\/span><\/span>/g, '[KATEX]').replace(/ style="[^"]*"/g, '').slice(0, 520)
            o.undoSelection = await js(`(() => { const s = getSelection(); const n = s.anchorNode; return JSON.stringify({ n: n ? (n.nodeType === 3 ? '#text(' + JSON.stringify(n.data.slice(-10)) + ')' : n.nodeName) : null, a: s.anchorOffset, f: s.focusOffset, collapsed: s.isCollapsed }) })()`)
            o.displayMath = await js(`JSON.stringify([...document.querySelectorAll('.nd-content .math-tex')].map(e => ({ tex: e.getAttribute('data-tex'), display: e.getAttribute('data-display'), at: (e.closest('div,h1,h2,h3,p,li,blockquote,pre')?.textContent || '').replace(/\\u200B/g, '').slice(0, 24) })))`)
            // the save (debounced) must not keep the caret helpers
            await pause(1300)
            o.saved = JSON.parse(await js(`(async () => {
              const n = await window.api.notes.get(window.__todoDebug.state.selectedNoteId)
              const rows = await window.api.notes.list({ q: null })
              const row = rows.find(x => x.id === n.id) || {}
              const c = n.content || ''
              return JSON.stringify({
                zwsp: c.includes('\\u200B'), katex: c.includes('katex'),
                has: ['<h1', '<ul', '<ol', 'md-task', '<blockquote', '<pre', '<hr', '<b>', '<i>', '<s>', '<mark', 'href="https://example.com"', 'math-tex'].filter(t => c.includes(t)),
                preview: (row.preview || '').slice(0, 400)
              })
            })()`))
            // pasted markdown
            o.paste = JSON.parse(await js(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              const ed = document.querySelector('.nd-content')
              ed.focus()
              const r = document.createRange()
              r.selectNodeContents(ed)
              r.collapse(false)
              const sel = getSelection()
              sel.removeAllRanges()
              sel.addRange(r)
              const dt = new DataTransfer()
              dt.setData('text/plain', '# 粘贴标题\\n\\n- 列表一\\n- 列表二\\n\\n> 引用\\n\\n| 甲 | 乙 |\\n| --- | --- |\\n| 1 | 2 |\\n\\n\`code\` 与 $y = mx$')
              ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
              await sleep(500)
              return JSON.stringify({ html: ed.innerHTML.replace(/\\u200B/g, '').slice(-1100) })
            })()`))
            // with the shortcut switched off everything stays text
            await js(`(async () => {
              await window.api.settings.set('markdownInput', false)
              const s = window.__todoDebug.state
              s.settings = { ...s.settings, markdownInput: false }
              return 1
            })()`)
            await caretEnd('.nd-content')
            await type('\n# 不是标题 **不转换**')
            await pause(200)
            o.offHtml = (await html('.nd-content')).slice(-60)
            await js(`(async () => {
              await window.api.settings.set('markdownInput', true)
              const s = window.__todoDebug.state
              s.settings = { ...s.settings, markdownInput: true }
              return 1
            })()`)
            // the last line goes again: it would be wrong on screen
            await js(`(() => {
              const ed = document.querySelector('.nd-content')
              ed.innerHTML = ed.innerHTML.replace(/<div># 不是标题 \\*\\*不转换\\*\\*<\\/div>$/, '<div>— 完 —<\\/div>').replace(/(<div>)# 不是标题 \\*\\*不转换\\*\\*(<br>)?<\\/div>$/, '$1— 完 —$2')
              ed.dispatchEvent(new Event('input', { bubbles: true }))
              return 1
            })()`)
            await pause(300)
            o.toolbar = JSON.parse(await js(`JSON.stringify([...document.querySelectorAll('.rt-toolbar .rt-btn')].map(b => ({ label: b.getAttribute('aria-label'), svg: !!b.querySelector('svg') })))`))
            o.errors = await js("JSON.stringify((window.__errs || []).slice(0, 4))")
            await pause(1200)
            await shot('md-detail.png')
            // the cheat sheet
            await js("[...document.querySelectorAll('.rt-btn')].find(b => /Markdown/.test(b.getAttribute('aria-label') || ''))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))")
            await pause(500)
            o.mdPop = await js("!!document.querySelector('.rt-md-pop')")
            await shot('md-help.png')
            await js("document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))")
            await pause(300)
            // the sticky popup
            await js(`(() => {
              window.__todoDebug.state.notePopupId = window.__todoDebug.state.selectedNoteId
              return 1
            })()`)
            await pause(1000)
            await shot('md-sticky.png')
            await caretEnd('.sp-content')
            await type('\n### 弹窗标题')
            await pause(300)
            o.stickyHtml = (await html('.sp-content')).slice(-80)
            await pause(1200)
            // the settings page
            await js(`(() => {
              window.__todoDebug.state.notePopupId = null
              window.__todoDebug.state.settingsOpen = true
              return 1
            })()`)
            await pause(500)
            await js("[...document.querySelectorAll('.settings-side .side-tab')].find(b => /便签|Notes/.test(b.textContent))?.click()")
            await pause(600)
            o.settings = JSON.parse(await js(`JSON.stringify({
              tab: [...document.querySelectorAll('.settings-side .side-tab')].find(b => b.classList.contains('active'))?.textContent.trim(),
              switches: [...document.querySelectorAll('.settings-modal input[type=checkbox]')].length,
              hasVoice: !!document.querySelector('.settings-modal input[type=range]'),
              mic: !!document.querySelector('.settings-modal .keys-col')
            })`))
            await shot('md-settings.png')
            await js("window.__todoDebug.state.settingsOpen = false")
            // the document on disk, as TextEdit reads it
            try {
              const id = o.setup.id
              const file = path.join(app.getPath('userData'), 'notes', `${id}.rtf`)
              await pause(900)
              const doc = fs.readFileSync(file, 'utf8')
              fs.writeFileSync(path.join(shotDir, 'md-note.rtf'), doc)
              o.rtf = {
                listTable: doc.includes('\\listtable'),
                noClosedGroups: !/\{\\(b|i|ul|strike|cf\d+|fs\d+) \}/.test(doc),
                highlight: doc.includes('\\highlight1\\cb1'),
                link: doc.includes('HYPERLINK "https://example.com"'),
                heading: doc.includes('\\fs32'),
                zwsp: doc.includes('\u200B')
              }
              if (fs.existsSync('/usr/bin/textutil')) {
                const out = path.join(shotDir, 'md-note.html')
                try {
                  require('child_process').execFileSync('textutil', ['-convert', 'html', '-output', out, file])
                  const page = fs.readFileSync(out, 'utf8')
                  const flat = page.replace(/&nbsp;|\u00a0/g, ' ').replace(/<[^>]+>/g, '')
                  o.rtf.textEdit = {
                    bold: /<b>粗体<\/b>/.test(page),
                    italic: /<i>斜体<\/i>/.test(page),
                    highlight: /background-color: #ffdc00/i.test(page),
                    link: /<a href="https:\/\/example\.com">/.test(page),
                    lists: (page.match(/<li/g) || []).length,
                    heading: /font: 16\.0px/.test(page),
                    table: /<table/.test(page),
                    checkbox: /☐/.test(page),
                    formula: flat.includes('$x^2$'),
                    text: flat.replace(/\s+/g, ' ').slice(0, 300)
                  }
                } catch (e) { o.rtf.textutil = String(e && e.message || e) }
              }
            } catch (e) { o.rtf = 'FAIL:' + (e && e.message || e) }
            fs.writeFileSync(path.join(shotDir, 'md.json'), JSON.stringify(o, null, 2))
          } catch (e) { if (String(e && e.message) !== 'PROBE-STOP') fs.writeFileSync(path.join(shotDir, 'md.json'), 'FAIL:' + (e?.stack || e)) }
        }
        // ---- v47: read aloud + dictation (with a canned microphone) ----
        if (process.env.TODOMENU_SPEECH) {
          const wc = mainWindow.webContents
          const js = (code) => wc.executeJavaScript(code, true)
          const pause = (ms) => new Promise((r) => setTimeout(r, ms))
          const shot = async (name) => {
            const img = await wc.capturePage()
            fs.writeFileSync(path.join(shotDir, name), img.toPNG())
          }
          try {
            const o = {}
            // the window in front, like a user who clicks the microphone
            mainWindow.focus()
            await pause(400)
            o.focus = await js('JSON.stringify({ has: document.hasFocus(), visible: document.visibilityState })')
            // every toast that shows up (the failures are only announced there)
            await js(`(() => {
              window.__toasts = []
              const seen = new Set()
              const scan = () => {
                for (const el of document.querySelectorAll('.toast, [class*="toast"]')) {
                  const text = (el.textContent || '').trim()
                  if (text && !seen.has(text)) { seen.add(text); window.__toasts.push(text.slice(0, 80)) }
                }
              }
              new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true })
              scan()
              return 1
            })()`)
            const state = () => js(`JSON.stringify(((s) => ({ listening: s.listening, speaking: s.speaking, loading: s.loading, level: Number(s.level || 0).toFixed(2), draft: s.draft, progress: Number(s.progress || 0).toFixed(2) }))(window.__todoDebug.speech))`)
            o.status = await js('window.api.speech.status()')
            o.test = await js('window.api.speech.test()')
            o.media = await js('JSON.stringify({ devices: !!navigator.mediaDevices, highlight: typeof Highlight !== "undefined" && !!CSS.highlights })')
            o.setup = JSON.parse(await js(`(async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms))
              window.__todoDebug.switchMode('note')
              await sleep(700)
              const n = await window.api.notes.create({
                title: 'PROBE-SPEECH',
                content: '<h2>周会纪要</h2><div>今天下午三点在小会议室开周会，请带上上周的进展。</div><div>周三之前把设计稿发给评审同学。</div>'
              })
              await sleep(400)
              window.__todoDebug.state.selectedNoteId = n.id
              await sleep(900)
              return JSON.stringify({ id: n.id, editor: !!document.querySelector('.nd-content') })
            })()`))
            // 1) the whole note, read aloud from its title
            o.buttons = JSON.parse(await js(`JSON.stringify([...document.querySelectorAll('.rt-btn')].filter(b => /朗读|语音输入|Dictate/.test(b.getAttribute('aria-label') || '')).map(b => ({ label: b.getAttribute('aria-label'), disabled: b.disabled, cls: b.className, opacity: getComputedStyle(b).opacity, rect: (() => { const r = b.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] })() })))`))
            o.renderer = JSON.parse(await js(`JSON.stringify({ configured: window.__todoDebug.speech.configured, iat: window.__todoDebug.speech.iatConfigured, tts: window.__todoDebug.speech.ttsConfigured, api: typeof window.api.speech.ttsStart })`))
            const speaker = "[...document.querySelectorAll('.rt-btn')].find(b => /朗读|Read aloud|Stop reading/i.test(b.getAttribute('aria-label') || ''))"
            await js(`${speaker}?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
            const readText = () => js(`(() => {
              const hl = CSS.highlights.get('speech-read')
              if (!hl) return ''
              let text = ''
              for (const r of hl) text += r.toString()
              return text
            })()`)
            let waited = 0
            let lit = ''
            const timeline = [await state()]
            while (waited < 20000) {
              await pause(250)
              waited += 250
              lit = await readText()
              if (timeline.length < 16 || lit) timeline.push(await state())
              if (lit) break
            }
            o.readingTimeline = timeline
            o.reading = { ms: waited, lit: lit.slice(0, 40), state: JSON.parse(await state()) }
            if (process.env.TODOMENU_SPEECH_ONLY === 'read') {
              fs.writeFileSync(path.join(shotDir, 'speech.json'), JSON.stringify(o, null, 2))
              throw new Error('PROBE-STOP')
            }
            o.readingButton = await js(`(() => {
              const b = [...document.querySelectorAll('.rt-btn')].find(b => /朗读|Read aloud|Stop reading/i.test(b.getAttribute('aria-label') || ''))
              return b ? b.className : null
            })()`)
            await pause(1500)
            lit = await readText()
            o.reading.later = lit.slice(0, 40)
            await shot('speech-reading.png')
            // the reading ends by itself
            waited = 0
            while (waited < 40000) {
              const on = await js(`(() => {
                const b = [...document.querySelectorAll('.rt-btn')].find(b => /朗读|Read aloud|Stop reading/i.test(b.getAttribute('aria-label') || ''))
                return !!b && b.classList.contains('on')
              })()`)
              if (!on) break
              await pause(400)
              waited += 400
            }
            o.reading.over = { ms: waited, litLeft: await readText() }
            // 2) only the selection
            await js(`(() => {
              const ed = document.querySelector('.nd-content')
              const node = [...ed.querySelectorAll('div')][0].firstChild
              const r = document.createRange()
              r.setStart(node, 0)
              r.setEnd(node, 8)
              const sel = getSelection()
              sel.removeAllRanges()
              sel.addRange(r)
              return 1
            })()`)
            await js(`${speaker}?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
            waited = 0
            let sel = ''
            while (waited < 20000) {
              await pause(250)
              waited += 250
              sel = await readText()
              if (sel) break
            }
            o.selection = { ms: waited, lit: sel.slice(0, 40) }
            await js(`${speaker}?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
            await pause(400)
            o.selectionStopped = (await readText()) === ''
            // 3) dictation: the canned microphone says a sentence
            await js(`(() => {
              const ed = document.querySelector('.nd-content')
              ed.focus()
              const r = document.createRange()
              r.selectNodeContents(ed)
              r.collapse(false)
              const sel = getSelection()
              sel.removeAllRanges()
              sel.addRange(r)
              return 1
            })()`)
            // the canned microphone. A real capture would stop at the system's
            // microphone prompt — so the page's getUserMedia hands out a
            // stream that plays the WAV; everything after it is the app's own code
            const wav = fs.readFileSync(process.env.TODOMENU_SPEECH_WAV).toString('base64')
            o.stub = await js(`(async () => {
              const bin = atob(${JSON.stringify(wav)})
              const bytes = new Uint8Array(bin.length)
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
              const pcm = bytes.subarray(44)
              const samples = pcm.length >> 1
              const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
              const ctx = new AudioContext({ sampleRate: 16000 })
              await ctx.resume()
              const buffer = ctx.createBuffer(1, samples, 16000)
              const data = buffer.getChannelData(0)
              for (let i = 0; i < samples; i++) data[i] = view.getInt16(i * 2, true) / 32768
              const dest = ctx.createMediaStreamDestination()
              const src = ctx.createBufferSource()
              src.buffer = buffer
              src.connect(dest)
              navigator.mediaDevices.getUserMedia = async () => { try { src.start() } catch { /* already playing */ } return dest.stream }
              return JSON.stringify({ samples, seconds: (samples / 16000).toFixed(2), state: ctx.state, channels: dest.channelCount })
            })()`)
            await js("document.querySelector('.rt-mic')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))")
            waited = 0
            let draft = ''
            const micTimeline = [await state()]
            while (waited < 25000) {
              await pause(300)
              waited += 300
              draft = await js("document.querySelector('.speech-draft')?.textContent || ''")
              if (micTimeline.length < 14 || draft) micTimeline.push(await state())
              if (draft) break
            }
            o.micTimeline = micTimeline
            o.dictation = { firstDraftMs: waited, draft, state: JSON.parse(await state()) }
            o.mic = await js(`(() => {
              const b = document.querySelector('.rt-mic')
              return b ? { cls: b.className, lv: b.style.getPropertyValue('--lv'), color: getComputedStyle(b).color } : null
            })()`)
            await pause(1200)
            await shot('speech-dictation.png')
            // the audio ends → the service returns the final result → the
            // draft becomes real text and the microphone closes
            waited = 0
            while (waited < 45000) {
              const on = await js("document.querySelector('.rt-mic')?.classList.contains('on')")
              if (!on) break
              await pause(500)
              waited += 500
            }
            o.dictation.over = { ms: waited, stillOn: await js("document.querySelector('.rt-mic')?.classList.contains('on')") }
            await pause(600)
            o.dictation.html = (await js("(document.querySelector('.nd-content')?.innerHTML || '').replace(/\\u200B/g, '')")).slice(-160)
            o.dictation.draftLeft = await js("!!document.querySelector('.speech-draft')")
            o.errors = await js("JSON.stringify((window.__errs || []).slice(0, 4))")
            o.toasts = await js("JSON.stringify(window.__toasts || [])")
            o.audio = await js(`(async () => {
              try {
                const ctx = new AudioContext()
                await ctx.resume()
                const out = { state: ctx.state, rate: ctx.sampleRate }
                ctx.close()
                return JSON.stringify(out)
              } catch (e) { return 'FAIL ' + (e && e.message) }
            })()`)
            await js("document.querySelector('.rt-mic')?.classList.contains('on') ? document.querySelector('.rt-mic').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })) : 0")
            fs.writeFileSync(path.join(shotDir, 'speech.json'), JSON.stringify(o, null, 2))
          } catch (e) { if (String(e && e.message) !== 'PROBE-STOP') fs.writeFileSync(path.join(shotDir, 'speech.json'), 'FAIL:' + (e?.stack || e)) }
        }
      } catch (e) { console.error('shot failed', e) }
      if (process.env.TODOMENU_DARK) db.setSetting('theme', 'system')
      // TODOMENU_KEEP=1 leaves the app running (for the live GUI checks)
      if (!process.env.TODOMENU_KEEP) app.quit()
    })
  }
}

/* ---------- keeping a window on top ---------- */

/**
 * The menu bar must not push the window down.
 *
 * With the Dock icon hidden the app is a MENU BAR APP: it owns no menu bar
 * of its own, so macOS orders its windows BELOW the windows of the frontmost
 * regular app. When the auto-hidden menu bar pops up at the top of the
 * screen, that app is activated — its windows are raised and the Tomatodo
 * window visibly drops a layer.
 *
 * The fix: while the pointer is at the top of the screen (the strip where
 * the menu bar appears) the window floats, so it stays in front. The moment
 * the pointer leaves, it goes back to the normal layer — the app stays
 * click-through and out of the way the rest of the time.
 */
let menuGuard = null
let windowLevel = null   // what the window is set to right now
let userPinned = false   // the user pinned the window (the 置顶 button)

function setWindowLevel(level) {
  if (windowLevel === level) return
  windowLevel = level
  const w = mainWindow
  if (!w || w.isDestroyed()) return
  try {
    if (level) w.setAlwaysOnTop(true, level)
    else w.setAlwaysOnTop(false)
  } catch { /* ignore */ }
}

function menuGuardTick() {
  const w = mainWindow
  if (!w || w.isDestroyed() || !w.isVisible()) { stopMenuGuard(); return }
  // the user pinned the window → it floats, always
  if (userPinned) { setWindowLevel('floating'); return }
  // a regular app owns the menu bar → the reveal changes nothing
  let menuBarApp = false
  try { menuBarApp = !!db.getSetting('hideDockIcon', false) } catch { /* ignore */ }
  if (!menuBarApp) { setWindowLevel(false); return }
  let near = false
  try {
    const p = screen.getCursorScreenPoint()
    const d = screen.getDisplayMatching(w.getBounds())
    // the pointer is in the strip where the menu bar slides in
    near = (p.y - d.bounds.y) <= 10
  } catch { /* ignore */ }
  setWindowLevel(near ? 'floating' : false)
}

function startMenuGuard() {
  if (menuGuard) return
  menuGuard = setInterval(menuGuardTick, 250)
}
function stopMenuGuard() {
  if (!menuGuard) return
  clearInterval(menuGuard)
  menuGuard = null
}

/**
 * macOS demotes a background app's floating window: when another app is
 * activated (and that is exactly what happens when the auto-hidden menu bar
 * pops up at the top of the screen) the window drops back to the normal
 * layer and ends up BEHIND the app that took over.
 *
 * The pin therefore re-asserts the floating level while the app is in the
 * background — a pinned window must never slide down a layer.
 */
let topWatch = null
function keepOnTop() {
  if (topWatch) return
  topWatch = setInterval(() => {
    const w = mainWindow
    if (!w || w.isDestroyed() || !w.isAlwaysOnTop()) { stopKeepOnTop(); return }
    // in the foreground macOS keeps the level by itself
    if (w.isFocused()) return
    windowLevel = 'floating'
    try { w.setAlwaysOnTop(true, 'floating') } catch { /* ignore */ }
  }, 1200)
}
function stopKeepOnTop() {
  if (!topWatch) return
  clearInterval(topWatch)
  topWatch = null
}

/* ---------- the pomodoro minimal mode (its own window) ---------- */

/**
 * May the minimal mode and the main window be on screen together?
 *
 * The default is NO: the minimal mode owns the screen. The user can allow
 * both in the settings (设置 → 番茄钟).
 */
export function focusCoexist() {
  try { return db.getSetting('focusCoexist', false) === true } catch { return false }
}

function createFocusWindow() {
  focusWindow = new BrowserWindow({
    width: FOCUS_W,
    height: FOCUS_H,
    // the size is locked: the card is a fixed layout, so a bigger window
    // would only stretch it
    minWidth: FOCUS_W, maxWidth: FOCUS_W,
    minHeight: FOCUS_H, maxHeight: FOCUS_H,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    skipTaskbar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 10 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b32' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  focusWindow.loadFile(path.join(__dirname, '../renderer/focus.html'))
  // belt and braces — a stray resize snaps straight back
  focusWindow.setResizable(false)
  // the card floats above the other apps (it is a 320×140 pomodoro card —
  // it must stay visible while the user works in something else); the pin
  // button raises it even further, above the menu bar
  focusWindow.setAlwaysOnTop(true, 'floating')
  focusWindow.on('resize', () => {
    if (!focusWindow || focusWindow.isDestroyed()) return
    const b = focusWindow.getBounds()
    if (b.width === FOCUS_W && b.height === FOCUS_H) return
    focusWindow.setBounds({ x: b.x, y: b.y, width: FOCUS_W, height: FOCUS_H })
  })
  focusWindow.on('closed', () => {
    focusWindow = null
    broadcast('focus:state', false)
    // the minimal mode was hiding the main window (no coexisting) — bring it back
    if (!quitting && !focusCoexist() && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show()
    }
  })
  return focusWindow
}

/** show (or create) the minimal tomato card */
export function openFocusWindow() {
  if (!focusWindow || focusWindow.isDestroyed()) createFocusWindow()
  const w = focusWindow
  w.show()
  w.focus()
  // without coexisting the two windows may not be on screen together
  if (!focusCoexist() && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.hide()
  }
  broadcast('focus:state', true)
  return true
}

/** close the minimal tomato card */
export function closeFocusWindow() {
  if (focusWindow && !focusWindow.isDestroyed()) focusWindow.close()
  return true
}

export function isFocusWindowOpen() {
  return !!(focusWindow && !focusWindow.isDestroyed() && focusWindow.isVisible())
}

/**
 * The ONE way the main window comes to the front.
 *
 * Every normal-mode feature (menu commands, deep links, tray items,
 * notification clicks) goes through here, so the coexist rule is applied
 * in exactly one place:
 *   - coexisting allowed → the main window is raised in front, the minimal
 *     card keeps running next to it;
 *   - coexisting not allowed → the minimal card is closed first, then the
 *     main window opens.
 */
export function revealMainWindow() {
  if (!focusCoexist()) closeFocusWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return false
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  // a pinned window keeps its level (macOS may have dropped it while the
  // app was in the background)
  if (mainWindow.isAlwaysOnTop()) {
    try { mainWindow.setAlwaysOnTop(true, 'floating') } catch { /* ignore */ }
  }
  try { mainWindow.moveTop() } catch { /* not on every platform */ }
  return true
}

/** create a note with its RTF document on disk (demo seed + migrations) */
function seedNote({ title, content, color, pinned }) {
  const html = /<[a-z]/i.test(content || '') ? content : `<p>${(content || '').replace(/\n/g, '<br>')}</p>`
  const note = db.createNote({ title, content: html, color, pinned })
  try {
    const dir = path.join(app.getPath('userData'), 'notes')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${note.id}.rtf`)
    fs.writeFileSync(file, htmlToRtf(html), 'utf8')
    db.updateNote(note.id, { file, preview: htmlToText(html).slice(0, 500) })
  } catch (e) { console.error('SEED NOTE FILE FAILED:', e && e.stack || e) }
  return note
}

/**
 * Keep the "one note = one RTF document" invariant true.
 *
 * The RTF file is the source of truth for a note's rich content, but the
 * database row carries a plain copy. If a write ever failed (or a file was
 * removed behind our back) the note would silently lose its document — so on
 * every start we rebuild the missing documents from the stored content and
 * drop files that no longer belong to a note.
 */
/** the layout of the note documents: bump it whenever htmlToRtf learns to
 *  carry more, so the files on disk are written again in the better format */
const NOTE_RTF_VERSION = 2

function repairNoteFiles() {
  const dir = path.join(app.getPath('userData'), 'notes')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  let rebuilt = 0
  let removed = 0
  let upgraded = false
  try {
    // documents written before the current format are written again from the
    // stored content (the first format lost bold / italic / colour / size)
    const stampFile = path.join(dir, '.rtf-format')
    let stamp = 0
    try { stamp = Number(fs.readFileSync(stampFile, 'utf8')) || 0 } catch { /* first start */ }
    upgraded = stamp < NOTE_RTF_VERSION
    const notes = db.listNotes({ limit: 100000 })
    const known = new Set()
    for (const n of notes) {
      known.add(`${n.id}.rtf`)
      const file = path.join(dir, `${n.id}.rtf`)
      if (fs.existsSync(file) && !upgraded) continue
      try {
        fs.writeFileSync(file, htmlToRtf(n.content || ''), 'utf8')
        db.setNoteFile(n.id, file)
        rebuilt++
      } catch (e) {
        console.error('NOTE FILE REBUILD FAILED:', n.id, e && e.message || e)
      }
    }
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.rtf')) continue
      if (known.has(f)) continue
      try { fs.unlinkSync(path.join(dir, f)); removed++ } catch { /* ignore */ }
    }
    if (upgraded) {
      try { fs.writeFileSync(stampFile, String(NOTE_RTF_VERSION)) } catch { /* retried on the next start */ }
    }
  } catch (e) {
    console.error('NOTE FILE REPAIR FAILED:', e && e.message || e)
  }
  if (upgraded) {
    console.log(`[notes] wrote ${rebuilt} document(s) in the format of version ${NOTE_RTF_VERSION}`)
  } else if (rebuilt || removed) {
    console.log(`[notes] repaired ${rebuilt} missing document(s), removed ${removed} orphan(s)`)
  }
  return { rebuilt, removed, upgraded }
}

/**
 * Regenerate the plain-text previews from the stored content. The preview
 * conversion used to flatten line breaks (\n → space), so notes typed on
 * several lines showed as one paragraph in the card list — recompute on
 * start, writing only the rows that actually differ.
 */
function repairNotePreviews() {
  try {
    const notes = db.listNotes({ limit: 100000 })
    let fixed = 0
    for (const n of notes) {
      const want = htmlToText(n.content || '').slice(0, 500)
      if ((n.preview || '') !== want) {
        db.setNotePreview(n.id, want)
        fixed++
      }
    }
    if (fixed) console.log(`[notes] regenerated ${fixed} preview(s) with preserved line breaks`)
    return fixed
  } catch (e) {
    console.error('NOTE PREVIEW REPAIR FAILED:', e && e.message || e)
    return 0
  }
}

/**
 * The speech credentials of an older version — one set for both services —
 * become the two sets of the speech page (recognition and synthesis are
 * two different applications on the 讯飞 console). The keys the user had
 * entered keep working; the ones that came with a build are gone with it.
 */
function migrateSpeechKeys() {
  try {
    const OLD = { AppId: 'speechAppId', ApiKey: 'speechApiKey', ApiSecret: 'speechApiSecret' }
    const values = {}
    for (const [field, key] of Object.entries(OLD)) {
      const v = db.getSetting(key)
      values[field] = typeof v === 'string' ? v.trim() : ''
    }
    if (!Object.values(values).some(Boolean)) return 0
    let moved = 0
    for (const prefix of ['speechIat', 'speechTts']) {
      for (const [field, value] of Object.entries(values)) {
        if (!value) continue
        const key = prefix + field
        if (db.getSetting(key)) continue
        db.setSetting(key, value)
        moved++
      }
    }
    if (moved) console.log(`[speech] moved ${moved} credential value(s) into the new keys`)
    return moved
  } catch (e) {
    console.error('SPEECH KEY MIGRATION FAILED:', e && e.message || e)
    return 0
  }
}

/** demo content for UI review (only with TODOMENU_DEMO=1, dev-local DB) */
function seedDemo() {
  if (db.getSetting('demo_seeded', false)) return
  const today = localYMD()
  const tomorrow = localYMD(1)
  const week = localYMD(5)
  const yesterday = localYMD(-1)
  db.createTask({ subject: '完成逆向规格文档', due_date: today, importance: 'important', my_day_date: today })
  db.createTask({ subject: '实现菜单栏快速添加面板', due_date: today, my_day_date: today })
  db.createTask({ subject: '周会同步进度', due_date: week, importance: 'normal' })
  db.createTask({ subject: '回复审阅意见（逾期示例）', due_date: yesterday })
  db.createTask({ subject: '明天 3点 预约牙医', due_date: tomorrow })
  db.createTask({ subject: '买菜：鸡蛋、牛奶、青菜', my_day_date: today })
  db.createTask({ subject: '每周跑步三次', recurrence_json: JSON.stringify({ type: 'weekly', interval: 1, weekdays: [1, 3, 5] }), due_date: week })
  const t1 = db.createTask({ subject: '整理书房' })
  db.createStep({ task_id: t1.id, subject: '书籍分类' })
  db.createStep({ task_id: t1.id, subject: '清理桌面' })
  const done = db.createTask({ subject: '已完成示例：缴费' })
  db.updateTask(done.id, { status: 'completed', completed_at: new Date().toISOString() })

  seedNote({ title: '会议纪要 · 产品评审', content: '<p>1. 确认 v2 交互稿</p><p>2. 便签功能本周上线</p><p>3. 番茄钟进入内测</p>', color: 'yellow', pinned: 1 })
  seedNote({ title: '购物清单', content: '鸡蛋、牛奶、青菜、咖啡豆', color: 'green' })
  seedNote({ title: '灵感：菜单栏日历', content: '点击菜单栏图标显示迷你日历 + 今日任务', color: 'blue' })
  seedNote({ title: '健身计划', content: '周一 胸\n周三 背\n周五 腿', color: 'pink', pinned: 1 })
  seedNote({ title: '书摘', content: '「把最重要的事放在一天的开始。」', color: 'purple' })
  // a note with formulas — the editor renders them (the KaTeX markup is
  // built when the note is opened, so the seed stays small)
  seedNote({
    title: '公式笔记',
    content: '<p>等差数列求和：</p>' +
      '<p><span class="math-tex" data-tex="S_n=\\frac{n(a_1+a_n)}{2}" data-display="block" contenteditable="false"></span></p>' +
      '<p>这里：<span class="math-tex" data-tex="n=100,\\ a_1=1,\\ a_n=100" contenteditable="false"></span></p>' +
      '<p>一句话记：<b>（首项＋末项）×项数 ÷ 2</b></p>',
    color: 'purple'
  })
  db.setSetting('demo_seeded', true)
}

/**
 * Register the bundled WidgetKit extension with LaunchServices so the
 * desktop widgets show up in the widget gallery.
 */
function registerWidgetExtension() {
  if (process.platform !== 'darwin') return
  try {
    const appPath = app.getPath('exe')
    const appBundle = path.dirname(path.dirname(appPath))
    const appex = path.join(appBundle, 'Contents', 'PlugIns', 'TomatodoWidget.appex')
    if (!fs.existsSync(appex)) return
    const lsregister =
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
    execFile(lsregister, ['-f', appBundle], () => {})
  } catch { /* registration is best effort */ }
}

function localYMD(offset = 0) {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** send an event to every open renderer window */
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload)
  }
}

function broadcastChanged() {
  refreshTrayMenu()
  updateTrayTitle()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('db:changed')
  if (BrowserWindow.getAllWindows().some((w) => w !== mainWindow)) {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w !== mainWindow && !w.isDestroyed()) w.webContents.send('db:changed')
    }
  }
}

function updateBadge() {
  if (process.platform !== 'darwin') return
  const mode = db.getSetting('badge', 'never')
  if (mode === 'never') { app.dock.setBadge(''); return }
  const ov = db.overviewForTray()
  const n = mode === 'myday' ? ov.myday : mode === 'open' ? ov.open : ov.due
  app.dock.setBadge(n > 0 ? String(n) : '')
}

function handleDeepLink(url) {
  const u = String(url || '')
  // observed scheme shape: ms-to-do://tasks/<id> — open the main window on that task
  let m = u.match(/^ms-to-do:\/\/tasks\/(.+)$/)
  if (m && mainWindow) {
    revealMainWindow()
    mainWindow.webContents.send('app:openTask', m[1])
    return
  }
  // our own scheme (the desktop widgets deep-link here):
  //   tomatodo://task/<id> · tomatodo://note/<id> · tomatodo://open
  m = u.match(/^tomatodo:\/\/(task|note)\/(.+)$/)
  if (m && mainWindow) {
    revealMainWindow()
    mainWindow.webContents.send(m[1] === 'task' ? 'app:openTask' : 'app:openNote', decodeURIComponent(m[2]))
    return
  }
  if (u.startsWith('tomatodo://')) revealMainWindow()
}

function sendCommand(cmd) {
  // the pomodoro lives in the minimal window — it must not drag the main
  // window to the front, the card is its own surface
  if (cmd === 'open-pomodoro') { openFocusWindow(); return }
  if (mainWindow && !mainWindow.isDestroyed()) {
    revealMainWindow()
    mainWindow.webContents.send('app:command', cmd)
  }
}

/** paint the Dock icon (dev shows the default Electron icon otherwise) */
function setDockIcon() {
  if (process.platform !== 'darwin' || !app.dock) return
  try {
    const iconCandidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'icon.png') : null,
      path.join(__dirname, '..', '..', 'resources', 'icon.png'),
      path.join(app.getAppPath(), 'resources', 'icon.png')
    ].filter(Boolean)
    for (const iconPath of iconCandidates) {
      if (fs.existsSync(iconPath)) {
        const icon = nativeImage.createFromPath(iconPath)
        if (!icon.isEmpty()) {
          app.dock.setIcon(icon)
          break
        }
      }
    }
  } catch { /* icon is cosmetic */
  }
}

function registerIpc() {
  const notesDir = () => path.join(app.getPath('userData'), 'notes')
  const h = (channel, fn) => ipcMain.handle(channel, (_e, ...args) => fn(...args))

  h('lists:list', () => db.listLists())
  h('lists:counts', () => db.listCountByList())
  h('lists:create', (p) => { const r = db.createList(p); broadcastChanged(); return r })
  h('lists:update', (id, f) => { const r = db.updateList(id, f); broadcastChanged(); return r })
  h('lists:remove', (id) => { db.deleteList(id); broadcastChanged() })

  h('groups:list', () => db.listGroups())
  h('groups:create', (p) => { const r = db.createGroup(p); broadcastChanged(); return r })
  h('groups:update', (id, f) => { const r = db.updateGroup(id, f); broadcastChanged(); return r })
  h('groups:remove', (id) => { db.deleteGroup(id); broadcastChanged() })

  h('tasks:get', (id) => db.getTask(id))
  h('tasks:listByList', (id, opts) => db.listTasks(id, opts || {}))
  h('tasks:smart', (kind, opts) => db.querySmartList(kind, opts || {}))
  h('tasks:search', (q) => db.searchTasks(q))
  h('tasks:create', (p) => {
    const task = db.createTask(p)
    // strip-recognized-date behavior handled in renderer before create
    broadcastChanged()
    return task
  })
  h('tasks:update', (id, f) => {
    // recurring completion spawns the next occurrence (observed behavior)
    const r = db.updateTask(id, f)
    broadcastChanged()
    return r
  })
  h('tasks:complete', (id) => {
    const task = db.getTask(id)
    if (!task) return null
    const next = deriveNextOccurrence(task)
    if (next) {
      const created = db.createTask({ ...next, list_id: task.list_id })
      broadcastChanged()
      return created
    }
    return null
  })
  h('tasks:remove', (id) => { db.deleteTask(id); broadcastChanged() })
  h('tasks:restore', (snap) => {
    const r = db.restoreTask(snap)
    broadcastChanged()
    return r
  })
  h('tasks:removeCompleted', (listId) => { db.deleteCompletedTasks(listId); broadcastChanged() })
  h('tasks:move', (id, listId) => { const r = db.moveTaskTo(id, listId); broadcastChanged(); return r })
  h('tasks:copy', (id, listId) => {
    const t = db.getTask(id)
    if (!t) return null
    const { id: _omit, position: _p, ...rest } = t
    const copy = db.createTask({ ...rest, list_id: listId })
    broadcastChanged()
    return copy
  })
  h('tasks:reposition', (id, beforeId, afterId) => { const r = db.reposition(id, beforeId, afterId); broadcastChanged(); return r })

  h('steps:listByTask', (taskId) => db.listSteps(taskId))
  h('steps:create', (p) => { const r = db.createStep(p); broadcastChanged(); return r })
  h('steps:update', (id, f) => { const r = db.updateStep(id, f); broadcastChanged(); return r })
  h('steps:remove', (id) => { const r = db.deleteStep(id); broadcastChanged(); return r })

  h('attachments:listByTask', (taskId) => db.listAttachments(taskId))
  h('attachments:create', (p) => { const r = db.createAttachment(p); broadcastChanged(); return r })
  h('attachments:remove', (id) => { const r = db.deleteAttachment(id); broadcastChanged(); return r })

  h('settings:all', () => {
    const out = {}
    for (const row of db.allSettings()) out[row.key] = safeJSON(row.value)
    return out
  })
  h('settings:get', (k) => db.getSetting(k))
  h('settings:set', (k, v) => {
    db.setSetting(k, v)
    // a new location / API must not be masked by the cached payload
    if (k === 'quickSectionOrder' || k === 'quickModules') {
      // the quick panel must apply the new order / visibility immediately
      broadcast('quick:sectionOrder', v)
    }
    if (['weatherCity', 'weatherMode', 'weatherApiBase', 'weatherApiKey'].includes(k)) {
      invalidateWeatherCache()
      broadcast('weather:changed', { reason: k })
    }
    if (k === 'language') {
      const sys = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
      setMiniLang(v === 'en' ? 'en' : v === 'system' ? undefined : v)
      refreshTrayMenu()
      // every window follows the language (the minimal card included)
      broadcast('lang:changed', v)
    }
    if (k === 'showTray' || k === 'globalShortcut' || k === 'badge') {
      if (k === 'showTray') rebuildTray()
      else refreshTrayMenu()
      if (k === 'globalShortcut') registerGlobalShortcut()
      if (k === 'badge') updateBadge()
    }
    if (k === 'theme') {
      const pref = v
      const useDark = pref === 'dark' || (pref === 'system' && nativeTheme.shouldUseDarkColors)
      nativeTheme.themeSource = pref === 'system' ? 'system' : pref
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('theme:changed', useDark ? 'dark' : 'light')
    }
    if (k === 'focusCoexist') {
      // the rule applies at once: without coexisting the minimal card owns
      // the screen, so the main window steps aside
      if (!focusCoexist() && isFocusWindowOpen() && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide()
      }
    }
    return true
  })

  h('app:overview', () => db.overviewForTray())

  // ---- notes stored as RTF documents (Curiota-style) ----
  h('notes:writeFile', async (id, html) => {
    try {
      fs.mkdirSync(notesDir(), { recursive: true })
      const file = path.join(notesDir(), `${id}.rtf`)
      fs.writeFileSync(file, htmlToRtf(html || ''), 'utf8')
      db.updateNote(id, { file })
      return file
    } catch (e) { return null }
  })
  h('notes:readFile', async (id) => {
    try {
      const file = path.join(notesDir(), `${id}.rtf`)
      if (!fs.existsSync(file)) return null
      const rtf = fs.readFileSync(file, 'utf8')
      return rtfToHtml(rtf)
    } catch { return null }
  })
  h('notes:deleteFile', async (id) => {
    try {
      const file = path.join(notesDir(), `${id}.rtf`)
      if (fs.existsSync(file)) fs.unlinkSync(file)
      return true
    } catch { return false }
  })
  // copy a note to the system clipboard as RTF + HTML (interops with Word/Pages)
  h('app:copyNote', async (id) => {
    try {
      const note = db.getNote(id)
      if (!note) return false
      const { clipboard } = require('electron')
      // the text flavor goes through htmlToText so LINE BREAKS survive —
      // stripping tags with \s+→' ' flattened the note into one paragraph
      clipboard.write({
        text: htmlToText(note.content || ''),
        html: note.content || '',
        rtf: htmlToRtf(note.content || '')
      })
      return true
    } catch { return false }
  })

  // notes (quick memos)
  h('notes:list', (opts) => db.listNotes(opts || {}))
  h('notes:get', (id) => db.getNote(id))
  h('notes:create', async (p) => {
    const r = db.createNote(p)
    // every note is backed by an RTF document on disk
    try {
      fs.mkdirSync(notesDir(), { recursive: true })
      const file = path.join(notesDir(), `${r.id}.rtf`)
      fs.writeFileSync(file, htmlToRtf(r.content || ''), 'utf8')
      db.updateNote(r.id, { file })
    } catch { /* file is optional */ }
    broadcastChanged()
    return db.getNote(r.id)
  })
  h('notes:update', (id, f) => { const r = db.updateNote(id, f); broadcastChanged(); return r })
  h('notes:remove', (id) => {
    // deleting a note must also delete its RTF document on disk
    try {
      const n = db.getNote(id)
      const file = n?.file || path.join(notesDir(), `${id}.rtf`)
      if (file && fs.existsSync(file)) fs.unlinkSync(file)
    } catch { /* the file is optional */ }
    db.deleteNote(id)
    broadcastChanged()
  })
  // ---- backup ----
  h('backup:status', () => backupStatus())
  h('backup:settings', (patch) => backupStatusAfter(patch))
  h('backup:run', () => {
    const r = runBackup()
    if (r.ok) broadcastChanged()
    return r
  })
  h('backup:restore', async () => {
    // let the user pick the archive.
    // The dialog MUST be parented to the main window: a parentless native
    // dialog opens BEHIND the app on macOS — which is what hid it behind
    // the settings dialog.
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择备份文件',
      defaultPath: path.join(app.getPath('documents'), 'Tomatodo'),
      filters: [{ name: 'Tomatodo 备份', extensions: ['zip'] }, { name: '所有文件', extensions: ['*'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true }
    const r = restoreFromBackup(res.filePaths[0])
    if (r.ok) {
      broadcastChanged()
      broadcast('db:changed')
    }
    return r
  })
  h('backup:open', () => openBackupDir())
  h('notes:openDir', () => openNotesDir())
  h('notes:search', (q) => db.searchNotes(q))

  // pomodoro
  h('pomodoro:get', () => getPomodoro())
  h('pomodoro:start', (mode, minutes) => { updateTrayTitle(); return startPomodoro(mode, minutes) })
  h('pomodoro:pause', () => { updateTrayTitle(); return pausePomodoro() })
  h('pomodoro:reset', (mode) => { updateTrayTitle(); return resetPomodoro(mode) })
  // switch the phase by hand (专注 ↔ 休息)
  h('pomodoro:switchMode', () => { updateTrayTitle(); return switchPomodoroMode() })

  // weather
  h('weather:refresh', async () => {
    invalidateWeatherCache()
    const data = await getWeather()
    broadcast('weather:changed', { reason: 'refresh' })
    return data
  })
  h('weather:get', () => getWeather())

  // app icon as renderable URL (brand logo / about page)
  h('app:assetUrl', (name) => {
    const allow = new Set(['tomato-cutout.png', 'icon.png'])
    if (!allow.has(name)) return null
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, name) : null,
      path.join(__dirname, '..', '..', 'resources', name),
      path.join(app.getAppPath(), 'resources', name)
    ].filter(Boolean)
    for (const p of candidates) {
      if (fs.existsSync(p)) return 'file://' + p.split('/').map(encodeURIComponent).join('/')
    }
    return null
  })
  // inline a clipboard-referenced image (file:// → data URL) for rich notes
  h('clipboard:readImage', async (filePath) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) return null
      const st = fs.statSync(filePath)
      if (!st.isFile() || st.size > 12 * 1024 * 1024) return null
      const ext = path.extname(filePath).toLowerCase()
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' }[ext]
      if (!mime) return null
      const buf = fs.readFileSync(filePath)
      return `data:${mime};base64,${buf.toString('base64')}`
    } catch { return null }
  })

  // write plain text to the clipboard (the note's own line structure)
  h('clipboard:writeText', (text) => {
    try {
      if (typeof text !== 'string' || !text) return false
      const { clipboard } = require('electron')
      clipboard.writeText(text)
      return true
    } catch { return false }
  })

  // copy a picture (a data URL) to the clipboard — it can then be pasted
  // into Mail, Word or any other app
  h('clipboard:writeImage', async (dataUrl) => {
    try {
      if (typeof dataUrl !== 'string') return false
      const m = dataUrl.match(/^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,(.+)$/i)
      if (!m) return false
      const buf = Buffer.from(m[2], 'base64')
      if (!buf.length) return false
      const { clipboard, nativeImage } = require('electron')
      const img = nativeImage.createFromBuffer(buf)
      if (img.isEmpty()) return false
      clipboard.writeImage(img)
      return true
    } catch { return false }
  })

  // grow the app window so a sticky note can never overflow the viewport
  h('win:ensureBounds', (rect) => {
    if (!mainWindow || !rect) return null
    const b = mainWindow.getBounds()
    const needW = Math.max(b.width, Math.ceil(rect.x + rect.w + 24))
    const needH = Math.max(b.height, Math.ceil(rect.y + rect.h + 24))
    const screen = require('electron').screen.getPrimaryDisplay().workArea
    const w = Math.min(needW, screen.width)
    const h = Math.min(needH, screen.height)
    if (w !== b.width || h !== b.height) {
      const nb = { x: b.x, y: b.y, width: w, height: h }
      mainWindow.setBounds(nb, false)
      return nb
    }
    return b
  })

  h('app:iconUrl', () => {
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'icon.png') : null,
      path.join(__dirname, '..', '..', 'resources', 'icon.png'),
      path.join(app.getAppPath(), 'resources', 'icon.png')
    ].filter(Boolean)
    for (const p of candidates) {
      if (fs.existsSync(p)) return 'file://' + p.split('/').map(encodeURIComponent).join('/')
    }
    return null
  })

  h('dialog:pickImage', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
    })
    if (canceled || !filePaths[0]) return null
    return filePaths[0]
  })
  h('app:updateBadge', () => { updateBadge(); return true })
  h('app:export', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export data',
      defaultPath: path.join(app.getPath('documents'), `tomatodo-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePath) return null
    fs.writeFileSync(filePath, JSON.stringify(db.exportJSON(), null, 2))
    shell.showItemInFolder(filePath)
    return filePath
  })
  h('app:openExternal', (url) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
  })
  h('app:openPath', (p) => shell.openPath(p))
  h('dialog:pickFile', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] })
    if (canceled || !filePaths[0]) return null
    return { path: filePaths[0], name: path.basename(filePaths[0]) }
  })
  h('app:setLoginItem', (enabled) => {
    app.setLoginItemSettings({ openAtLogin: !!enabled })
    return true
  })
  h('app:getLoginItem', () => app.getLoginItemSettings().openAtLogin)
  // hide / restore the Dock icon (menu-bar-app style). The window keeps
  // working — it is reopened from the tray icon.
  h('app:setDockHidden', (on) => {
    if (process.platform !== 'darwin' || !app.dock) return false
    try {
      if (on) app.dock.hide()
      else {
        app.dock.show()
        try { setDockIcon() } catch { /* icon is cosmetic */ }
      }
      return true
    } catch { return false }
  })
  h('app:relaunchTray', () => { refreshTrayMenu(); updateTrayTitle(); return true })
  h('app:command-ack', () => true)

  h('win:close', () => mainWindow && mainWindow.close())
  h('win:minimize', () => mainWindow && mainWindow.minimize())
  h('win:toggleAlwaysOnTop', () => {
    if (!mainWindow) return false
    const on = !mainWindow.isAlwaysOnTop()
    userPinned = on
    windowLevel = on ? 'floating' : false
    mainWindow.setAlwaysOnTop(on, 'floating')
    if (on) { keepOnTop(); startMenuGuard() } else { stopKeepOnTop(); setWindowLevel(false) }
    return mainWindow.isAlwaysOnTop()
  })
  /* ---------- the pomodoro minimal mode (its own window) ---------- */
  h('focus:open', () => openFocusWindow())
  h('focus:close', () => closeFocusWindow())
  h('focus:isOpen', () => isFocusWindowOpen())
  // the card floats by default; the pin button raises it to the topmost
  // layer (it covers the menu bar too) and back again.
  // Electron has no getter for the level — the state is kept here.
  h('focus:togglePin', () => {
    if (!focusWindow || focusWindow.isDestroyed()) return false
    cardPinned = !cardPinned
    focusWindow.setAlwaysOnTop(true, cardPinned ? 'screen-saver' : 'floating')
    return cardPinned
  })
  // the single funnel for "bring the normal window to the front"
  h('app:revealMain', () => revealMainWindow())
  // test-only: run a menu command the way the menu bar does (the probe
  // cannot press a native accelerator)
  if (process.env.TODOMENU_TEST) {
    h('test:command', (cmd) => { sendCommand(cmd); return true })
    // let a probe end a phase without waiting for the clock
    h('test:phaseEnd', (mode) => { broadcast('pomo:phaseEnd', { mode: mode || 'work' }); return true })
    // what does the clipboard carry right now?
    h('test:clipboard', () => {
      try {
        const { clipboard } = require('electron')
        const img = clipboard.readImage()
        return {
          text: clipboard.readText(),
          imageSize: img && !img.isEmpty() ? { width: img.getSize().width, height: img.getSize().height } : null
        }
      } catch { return { text: '', imageSize: null } }
    })
  }
  // read-only: where the two windows are (used by the UI checks)
  h('app:windowsState', () => {
    const m = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const f = focusWindow && !focusWindow.isDestroyed() ? focusWindow : null
    const mb = m ? m.getBounds() : null
    const fb = f ? f.getBounds() : null
    return {
      coexist: focusCoexist(),
      main: m ? { visible: m.isVisible(), focused: m.isFocused(), width: mb.width, height: mb.height } : null,
      focus: f ? {
        visible: f.isVisible(),
        focused: f.isFocused(),
        width: fb.width,
        height: fb.height,
        resizable: f.isResizable(),
        minWidth: f.getMinimumSize()[0],
        minHeight: f.getMinimumSize()[1],
        maxWidth: f.getMaximumSize()[0],
        maxHeight: f.getMaximumSize()[1]
      } : null
    }
  })
}

function safeJSON(s) {
  if (s === null || s === undefined) return null
  try { return JSON.parse(s) } catch { return null }
}

// ---------- lifecycle ----------

// the desktop widgets deep-link into the app through this scheme
if (process.defaultApp) {
  app.setAsDefaultProtocolClient('tomatodo', process.execPath, [path.resolve(process.argv[1])])
} else {
  app.setAsDefaultProtocolClient('tomatodo')
}

// TODOMENU_SPEECH: dictation is driven by a canned microphone — Chromium's
// fake capture device playing a WAV file (no real microphone, no permission UI)
if (process.env.TODOMENU_SPEECH_WAV) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', process.env.TODOMENU_SPEECH_WAV)
  // the probe clicks are synthetic: no user gesture to unlock audio with
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
}

app.whenReady().then(() => {
  const info = db.openDatabase(app.getPath('userData'))
  console.log('[Tomatodo] sqlite driver:', info.driver, '→', info.file)

  // every note must have its RTF document on disk
  repairNoteFiles()
  // previews must carry the note's line breaks (old rows were flattened)
  repairNotePreviews()
  // the speech keys of an older version (one set) become the two sets
  migrateSpeechKeys()

  // scheduled backups (also catches a slot missed while the app was closed)
  startBackupScheduler()
  // make the widget extension discoverable (the widget gallery reads the
  // LaunchServices / ExtensionKit database — after an in-place upgrade the
  // bundle changed and the old registration no longer applies)
  registerWidgetExtension()
  // the widget extension fetches live data + sends actions over localhost
  startWidgetServer()

  // dock/window icon (dev shows the default Electron icon otherwise)
  setDockIcon()

  // menu-bar-app style: a hidden Dock icon is persisted in the settings and
  // re-applied on every start (the app stays fully usable from the tray)
  if (process.platform === 'darwin' && app.dock && db.getSetting('hideDockIcon', false)) {
    try { app.dock.hide() } catch { /* cosmetic */ }
  }

  // sync mini-language with saved preference
  const langPref = db.getSetting('language', 'system')
  const sysLang = app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  setMiniLang(langPref === 'system' ? sysLang : langPref)

  registerIpc()
  registerSpeechIpc()
  createMainWindow()
  setupTray({ getMainWindow: () => mainWindow, revealMainWindow, openFocusWindow })
  buildAppMenu({ getMainWindow: () => mainWindow, sendCommand })
  startReminders({ getWindow: () => mainWindow, tray: null, revealMainWindow })
  restorePomodoro()
  setPomodoroTickHook(() => updateTrayTitle())
  setPomodoroClickHook(() => revealMainWindow())
  // the phase that ended → the renderer plays its sound
  setPomodoroPhaseEndHook((mode) => { broadcast('pomo:phaseEnd', { mode }) })
  setWeatherRevealHook(() => revealMainWindow())
  updateBadge()

  // rebuild tray when settings change tray visibility
  ipcMain.on('app:rebuildTray', () => { refreshTrayMenu(); updateTrayTitle() })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().filter((w) => w !== null).length === 0) createMainWindow()
    else revealMainWindow()
  })
})

app.on('before-quit', () => { quitting = true; stopReminders() })
app.on('will-quit', () => { destroyTray() })
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// deep link
app.on('open-url', (e, url) => { e.preventDefault(); handleDeepLink(url) })

// theme sync to renderer on system change
nativeTheme.on('updated', () => {
  const mode = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('theme:changed', mode)
  }
})
