import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { harness } from './mock-provider'
import { importProject } from '../packages/project-io'
import { compile } from '../packages/scene-compiler'
test(
  'create, play, inspect, patch, generate image, export, reload and import',
  { timeout: 120000 },
  async () => {
    const h = await harness()
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
      args: JSON.parse(
        process.env.CHROMIUM_ARGS ??
          '["--enable-unsafe-swiftshader","--no-sandbox"]',
      ),
    })
    try {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 960 },
      })
      const failures: string[] = []
      page.on('pageerror', (e) => failures.push(e.message))
      await page.goto(h.url)
      await expect(page.locator('canvas')).toBeVisible()
      await expect(
        page.getByRole('heading', { name: '暮光遗迹.oui' }),
      ).toBeVisible()
      await page.getByLabel('创作任务').selectOption('create')
      await page.getByLabel('创作指令').fill('CREATE_TEST_LEVEL')
      await page.getByLabel('发送指令').click()
      await expect(page.locator('footer')).toContainText('R2')
      await page.getByRole('button', { name: '试玩关卡' }).click()
      await page.keyboard.down('KeyD')
      await expect(page.getByLabel('试玩 HUD')).toContainText('通关', {
        timeout: 20000,
      })
      await page.keyboard.up('KeyD')
      await page.getByRole('button', { name: '暂停检查', exact: true }).click()
      await page.getByRole('button', { name: '展开 角色', exact: true }).click()
      await page
        .getByRole('button', { name: 'player_visual', exact: true })
        .first()
        .click()
      await page.getByLabel('创作任务').selectOption('patch')
      await page.getByLabel('创作指令').fill('PATCH_PLAYER')
      await page.getByLabel('发送指令').click()
      await expect(page.getByRole('dialog')).toContainText('move')
      await page.getByRole('button', { name: '提交 2 项修改' }).click()
      await expect(page.locator('footer')).toContainText('R3')
      await expect(page.getByLabel('试玩 HUD')).toContainText('金币 1')
      await page.getByRole('button', { name: '编辑选取', exact: true }).click()
      await page.getByLabel('创作任务').selectOption('image')
      await page.getByLabel('创作指令').fill('small crystal')
      await page.getByLabel('发送指令').click()
      await expect(page.locator('footer'))
        .toContainText('R4', { timeout: 12000 })
        .catch(async (e) => {
          throw Error(
            String(e) +
              ' ' +
              (await page.locator('.feedback').allTextContents()),
          )
        })
      await page.evaluate(() => {
        document.addEventListener(
          'click',
          (e) => {
            const el = e.target
            if (el instanceof HTMLAnchorElement && el.download)
              document.body.dataset.archive = el.href
          },
          true,
        )
        const create = URL.createObjectURL.bind(URL)
        URL.createObjectURL = (obj) => {
          const url = create(obj)
          if (obj instanceof Blob && obj.type === 'application/zip')
            document.body.dataset.archive = url
          return url
        }
      })
      const download = page.waitForEvent('download')
      await page.getByRole('button', { name: '导出项目', exact: true }).click()
      assert.match((await download).suggestedFilename(), /\.ptah\.zip$/)
      const bytes = Buffer.from(
        await page.evaluate(async () =>
          Array.from(
            new Uint8Array(
              await (await fetch(document.body.dataset.archive!)).arrayBuffer(),
            ),
          ),
        ),
      )
      const project = importProject(bytes),
        scene = compile(
          project.source,
          project.assets.map((a) => a.id),
        )
      assert.equal(scene.nodes.get('move')?.props.speed, 180)
      assert.equal(scene.nodes.get('player_visual')?.props.color, '#F97316')
      assert.equal(project.assets.length, 1)
      assert.equal(project.annotations[0].authorId, 'player_visual')
      await page.reload()
      await expect(page.locator('footer')).toContainText('R4')
      await page
        .getByRole('button', { name: '项目与示例', exact: true })
        .click()
      await page.getByRole('button', { name: /晶石回廊/ }).click()
      await expect(page.locator('footer')).toContainText('R1')
      await page.locator('input[type=file]').setInputFiles({
        name: 'recovered.zip',
        mimeType: 'application/zip',
        buffer: bytes,
      })
      await expect(page.locator('footer')).toContainText('R4')
      await expect(
        page.getByRole('heading', { name: '暮光遗迹.oui' }),
      ).toBeVisible()
      await page.setViewportSize({ width: 390, height: 780 })
      await expect(page.locator('canvas')).toBeVisible()
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      )
      await expect(page.locator('.saved')).toHaveText('已保存')
      const storedSnapshot = (invalidate: boolean) =>
        new Promise<string>((resolve, reject) => {
          const req = indexedDB.open('ptah-studio', 1)
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction(
              'project',
              invalidate ? 'readwrite' : 'readonly',
            )
            const store = tx.objectStore('project')
            const read = store.get('current')
            let snapshot: string
            read.onsuccess = () => {
              const record = read.result
              if (invalidate) {
                record.source = record.source.replace(
                  'game2d/1.0',
                  'game2d/0.9',
                )
                store.put(record, 'current')
              }
              snapshot = JSON.stringify(record)
            }
            tx.oncomplete = () => {
              db.close()
              resolve(snapshot)
            }
            tx.onabort = () => reject(tx.error)
          }
        })
      const original = await page.evaluate(storedSnapshot, true)
      await page.reload()
      await expect(
        page.getByRole('heading', { name: '本地项目需要恢复' }),
      ).toBeVisible()
      const recovered = page.waitForEvent('download')
      await page.getByRole('button', { name: '导出恢复数据' }).click()
      assert.equal((await recovered).suggestedFilename(), 'ptah-recovery.json')
      await page.reload()
      await expect(page.getByRole('alert')).toBeVisible()
      assert.equal(await page.evaluate(storedSnapshot, false), original)
      assert.deepEqual(failures, [])
    } finally {
      await browser.close()
      await h.close()
    }
  },
)

test(
  'a failed preview frame recovers on the next chunk and interrupted creation restores the canvas',
  { timeout: 90000 },
  async () => {
    const h = await harness()
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
      args: JSON.parse(
        process.env.CHROMIUM_ARGS ??
          '["--enable-unsafe-swiftshader","--no-sandbox"]',
      ),
    })
    try {
      const page = await browser.newPage({
        viewport: { width: 1100, height: 850 },
      })
      await page.addInitScript({ path: 'tests/fixtures/preview-stream.js' })
      await page.goto(h.url)
      const canvas = page.locator('.viewport canvas')
      await expect(canvas).toBeVisible()
      type Controls = {
        delta: (s: string) => void
        close: () => void
        fail: boolean
        frames: number
      }
      const control = async (
        action: 'delta' | 'close' | 'fail' | 'frames',
        source = '',
      ) =>
        page.evaluate(
          ([action, text]) => {
            const c = (window as unknown as { previewTest: Controls })
              .previewTest
            if (action === 'delta') c.delta(text)
            if (action === 'close') c.close()
            if (action === 'fail') c.fail = true
            return c.frames
          },
          [action, source],
        )
      await expect.poll(() => control('frames')).toBeGreaterThan(0)
      const original = await canvas.screenshot()
      await page.getByLabel('创作任务').selectOption('create')
      await page.getByLabel('创作指令').fill('预览恢复验证')
      await page.getByLabel('发送指令').click()
      await control(
        'delta',
        'root = GameProject("p",{profile:"game2d/1.0",entry_scene:"main",viewport:[320,180],fixed_hz:60,input_map:{}},[main])\n',
      )
      await expect(page.locator('.feedback').first()).toContainText(
        '等待入口场景',
      )
      await control('fail')
      await control(
        'delta',
        'main = Scene2D("main",{},[art, ornament])\nart = Polygon2D("art",{polygon:[[0,0],[120,0],[0,120]],color:"#ffcc00"},[])\n',
      )
      await expect(
        page.getByText('测试帧已中断', { exact: true }),
      ).toBeVisible()
      const count = await control('frames')
      await control(
        'delta',
        'ornament = Polygon2D("ornament",{polygon:[[160,0],[240,0],[160,100]],color:"#ff7711"},[])\n',
      )
      await expect.poll(() => control('frames')).toBeGreaterThan(count)
      assert.ok(!(await canvas.screenshot()).equals(original))
      await control('close')
      await expect(page.locator('.feedback')).toContainText('连接中断')
      await expect(page.locator('footer')).toContainText('R1')
      await expect
        .poll(async () => (await canvas.screenshot()).equals(original))
        .toBe(true)
      // A plain Node separates a visible child from a translated, hidden CanvasItem.
      await page.getByRole('button', { name: '源码', exact: true }).click()
      await page
        .getByLabel('OpenUI 源码')
        .fill(
          [
            'root = GameProject("p",{profile:"game2d/1.0",entry_scene:"main",viewport:[320,180],fixed_hz:60,input_map:{}},[main])',
            'main = Scene2D("main",{},[outer])',
            'outer = Node2D("outer",{visible:false,position:[150,0]},[separator])',
            'separator = Node("separator",{},[art])',
            'art = Polygon2D("art",{name:"独立图形",polygon:[[0,0],[80,0],[0,80]],color:"#ff7711"},[])',
          ].join('\n'),
        )
      await page.getByRole('button', { name: '提交源码' }).click()
      await page.getByRole('button', { name: '场景', exact: true }).click()
      const bounds = await canvas.boundingBox()
      assert.ok(bounds)
      await canvas.click({
        position: {
          x: (bounds.width * 20) / 320,
          y: (bounds.height * 20) / 180,
        },
      })
      await expect(page.locator('.object-title h3')).toHaveText('独立图形')
    } finally {
      await browser.close()
      await h.close()
    }
  },
)
