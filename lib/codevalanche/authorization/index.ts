import { AuthorizationService } from "./AuthorizationService.ts"

let sharedService: AuthorizationService | null = null

export function getAuthorizationService(): AuthorizationService {
  if (!sharedService) {
    sharedService = new AuthorizationService()
  }
  return sharedService
}

export { AuthorizationService } from "./AuthorizationService.ts"
export {
  ALL_CODEVALANCHE_ACTIONS,
  CODEVALANCHE_ACTIONS,
} from "./actions.ts"
export type { CodevalancheActionName } from "./actions.ts"
