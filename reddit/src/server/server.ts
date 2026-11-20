import {once} from 'node:events'
import type {IncomingMessage, ServerResponse} from 'node:http'
import {context, reddit} from '@devvit/web/server'
import type {
  PartialJsonValue,
  TriggerResponse,
  UiResponse,
} from '@devvit/web/shared'
import {
  Endpoint,
  EndpointMethod,
  type ErrorRsp,
  type ProbeReq,
  type ProbeRsp,
  type SaveData,
  type SavePutReq,
  type SaveRemoveReq,
  type SavesListRsp,
} from '../shared/api.ts'
import {getSave, HttpError, listSaves, putSave, removeSave} from './saves.ts'

type AnyRsp =
  | ProbeRsp
  | SavesListRsp
  | SaveData
  | {ok: true}
  | UiResponse
  | TriggerResponse
  | ErrorRsp

export async function onReq(
  reqMsg: IncomingMessage,
  rspMsg: ServerResponse,
): Promise<void> {
  try {
    await route(reqMsg, rspMsg)
  } catch (err) {
    if (err instanceof HttpError) {
      writeJson<ErrorRsp>(
        err.status,
        {error: err.message, status: err.status},
        rspMsg,
      )
      return
    }
    const msg = `server error; ${err instanceof Error ? err.stack : err}`
    console.error(msg)
    writeJson<ErrorRsp>(500, {error: msg, status: 500}, rspMsg)
  }
}

async function route(
  reqMsg: IncomingMessage,
  rspMsg: ServerResponse,
): Promise<void> {
  const url = new URL(reqMsg.url ?? '/', 'http://x')
  const endpoint = url.pathname.slice(1) as Endpoint
  const method = EndpointMethod[endpoint]

  let rsp: AnyRsp
  if (method !== reqMsg.method) {
    rsp = {error: 'not found', status: 404}
  } else {
    switch (endpoint) {
      case Endpoint.Saves:
        rsp = await listSaves()
        break
      case Endpoint.SaveGet:
        rsp = await getSave(url.searchParams.get('slot') ?? '')
        break
      case Endpoint.SavePut:
        rsp = await putSave(await readJson<SavePutReq>(reqMsg))
        break
      case Endpoint.SaveRemove:
        rsp = await removeSave((await readJson<SaveRemoveReq>(reqMsg)).slot)
        break
      case Endpoint.Probe:
        rsp = await routeProbe(reqMsg)
        break
      case Endpoint.OnMenuNewPost:
        rsp = await routeMenuNewPost()
        break
      case Endpoint.OnAppInstall:
        rsp = await routeAppInstall()
        break
      default:
        endpoint satisfies never
        rsp = {error: 'not found', status: 404}
        break
    }
  }

  writeJson<PartialJsonValue>('status' in rsp ? rsp.status : 200, rsp, rspMsg)
}

async function routeProbe(reqMsg: IncomingMessage): Promise<ProbeRsp> {
  const req = await readJson<ProbeReq>(reqMsg)
  console.log(
    `[probe] ${req.kind} +${req.at}ms user=${context.userId ?? 'logged-out'} ${JSON.stringify(req.data)}`,
  )
  return {ok: true}
}

/** the title of the posts the app makes (on install, and from the community menu) */
const POST_TITLE = 'Civitas: build a city where every citizen lives a life'

async function routeMenuNewPost(): Promise<UiResponse> {
  const post = await reddit.submitCustomPost({title: POST_TITLE})
  return {
    showToast: {text: `Post ${post.id} created.`, appearance: 'success'},
    navigateTo: post.url,
  }
}

async function routeAppInstall(): Promise<TriggerResponse> {
  await reddit.submitCustomPost({title: POST_TITLE})
  return {}
}

async function readJson<T>(reqMsg: IncomingMessage): Promise<T> {
  const chunks: Uint8Array[] = []
  reqMsg.on('data', chunk => chunks.push(chunk))
  await once(reqMsg, 'end')
  return JSON.parse(`${Buffer.concat(chunks)}`)
}

function writeJson<T extends PartialJsonValue>(
  status: number,
  json: Readonly<T>,
  rsp: ServerResponse,
): void {
  const body = JSON.stringify(json)
  const len = Buffer.byteLength(body)
  rsp.writeHead(status, {
    'Content-Length': len,
    'Content-Type': 'application/json',
  })
  rsp.end(body)
}
