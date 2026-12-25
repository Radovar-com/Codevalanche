import { CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import {CodevalanchePullRequestError,normalizeCodevalanchePullRequestOid} from '../../../lib/codevalanche/workspace/git/prReadModel.ts'
import {translateCodevalancheStudio as studioT} from '../../../lib/localization/codevalancheStudioLocalization.ts'
import { CODEVALANCHE_STUDIO_PULL_REQUEST_LIST_LIMIT } from "./codevalancheStudioGitPullRequestsModel.ts"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"

/** The panel keeps ownership of JSON parsing, typed refusals and loading state. 100 is the most the route gives; without it it gives 30. */
export async function readCodevalancheStudioPullRequestListResponse(workspaceId:string):Promise<Response>{
 const path = codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests", workspaceId)
 return requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${path}?state=open&limit=${CODEVALANCHE_STUDIO_PULL_REQUEST_LIST_LIMIT}`),{method:'GET',cache:'no-store',timeoutMs:CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS})
}

/** Read-only comparison transport; the server resolves and verifies the repository. */
export async function readCodevalancheStudioPullRequestFileStatsResponse(input:{workspaceId:string;number:number;baseSha:string;headSha:string;signal?:AbortSignal}):Promise<Response>{
 const headSha=normalizeCodevalanchePullRequestOid(input.headSha),baseSha=normalizeCodevalanchePullRequestOid(input.baseSha)
 if(!headSha||!baseSha||!Number.isSafeInteger(input.number)||input.number<=0||input.number>9_999_999_999)throw new CodevalanchePullRequestError('request_invalid',studioT('studio.diffStats.unavailable'))
 const path = codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests/:param/files", input.workspaceId, String(input.number))
 return requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${path}?headSha=${encodeURIComponent(headSha)}&baseSha=${encodeURIComponent(baseSha)}`),{method:'GET',cache:'no-store',timeoutMs:CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS,...(input.signal?{signal:input.signal}:{})})
}
