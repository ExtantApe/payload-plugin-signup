import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Config, type Payload, type PayloadRequest } from 'payload'

import { signupPlugin, type SignupPluginOptions } from '../src/index.js'

// A throwaway site for tests: an in-memory MongoDB replica set, made-up people at example.com, and a stub mailer
// that keeps what it was asked to send. Everything it makes is removed by `stop`.
export type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
export type Mail = { to: string; subject: string; text: string }

export type Site = {
  payload: Payload
  mail: Mail[]
  stop: () => Promise<void>
}

let sites = 0
export const PW = 'correct horse battery'

export async function startSite(
  name: string,
  plugin: Partial<SignupPluginOptions> = {},
  extra: { config?: (config: Config) => Config; mode?: string; localization?: Config['localization']; i18n?: Config['i18n'] } = {},
): Promise<Site> {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const mail: Mail[] = []
  const payload = await getPayload({
    // Payload keeps one instance per key, so each site gets its own; the default key would hand back the stopped one.
    key: `site-${++sites}-${name}`,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(name), ensureIndexes: true }),
      email: (() => ({
        name: 'test',
        defaultFromAddress: 'noreply@example.com',
        defaultFromName: 'Test',
        sendEmail: async (m: Mail) => void mail.push({ to: m.to, subject: m.subject, text: m.text }),
      })) as never,
      collections: [{ slug: 'users', auth: true, access: { read: () => true }, fields: [{ name: 'name', type: 'text' }] }],
      admin: { user: 'users' },
      ...(extra.localization ? { localization: extra.localization } : {}),
      ...(extra.i18n ? { i18n: extra.i18n } : {}),
      plugins: [
        signupPlugin({
          answerAfterMs: 500,
          fields: [{ name: 'name', type: 'text', required: true }],
          access: { manage: (() => false) as never },
          rateLimit: async () => true,
          ...plugin,
        }),
        ...(extra.config ? [extra.config] : []),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  await payload.create({ collection: 'users', data: { email: 'staff@example.com', password: 'staff password long', name: 'Staff' } as never, overrideAccess: true })
  await payload.updateGlobal({ slug: 'signup-settings' as never, data: { mode: extra.mode ?? 'approval' } as never, overrideAccess: true })
  return {
    payload,
    mail,
    stop: async () => {
      await payload.destroy()
      await mongo.stop()
    },
  }
}

export const from = (address = '203.0.113.7') => ({ headers: new Headers({ 'x-forwarded-for': address }) }) as Partial<PayloadRequest>

/** The token in the newest confirmation email to an address. */
export const tokenFrom = (mail: Mail[], to: string) => {
  const m = [...mail].reverse().find((x) => x.to === to && x.subject.startsWith('Confirm'))
  return decodeURIComponent(/token=([^\s]+)/.exec(m?.text ?? '')?.[1] ?? '')
}

export const usersOf = async (payload: Payload, email: string) => (await payload.find({ collection: 'users', where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]
export const requestsOf = async (payload: Payload, email: string) =>
  (await payload.find({ collection: 'signup-requests' as never, where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]

let n = 0
export const fresh = (prefix = 'person') => `${prefix}${++n}@example.com`
