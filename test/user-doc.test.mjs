/**
 * test/user-doc.test.mjs — docs/USER-GUIDE.zh.md 的防漂移闸门。
 *
 * `scripts/check_user_doc.py` 会把文档里提到的配置键、工具名、命令、错误码
 * 逐条对到代码（Config schema / 工具注册 / dsh help / 文件系统）。文档改动后
 * 如果引用了代码里不存在的东西，这里必须变红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('USER-GUIDE.zh.md 与代码一致（config keys / tools / commands / errors）', () => {
  const python = spawnSync('python3', [path.join(REPO, 'scripts', 'check_user_doc.py')], {
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (python.error !== undefined && python.error.code === 'ENOENT') {
    assert.fail('python3 不可用：文档一致性闸门 scripts/check_user_doc.py 需要 python3')
  }
  const output = `${python.stdout ?? ''}${python.stderr ?? ''}`
  assert.equal(python.status, 0, `文档与代码不一致（check_user_doc.py）：\n${output}`)
})
