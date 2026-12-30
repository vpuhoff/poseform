import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Without `data` the server gets an empty folder of its own: tests must not see the poses of the user. */
export async function connect({ data, env = {} }: { data?: string; env?: Record<string, string> } = {}) {
  const own = data ?? await mkdtemp(join(tmpdir(), 'poseform-data-'))
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.ts', import.meta.url)), '--headless'],
    env: { ...process.env as Record<string, string>, ...env, POSEFORM_DATA: own } }))
  if (!data) client.onclose = () => { rm(own, { recursive: true, force: true }).catch(() => {}) }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 170_000 })
    return { error: !!r.isError, text: r.content[0].text as string, image: r.content[1]?.data as string | undefined }
  }
  return { client, call }
}
