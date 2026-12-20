import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {redactSecretLikeJsonLines,redactSecretLikePlainText,readOwnerSecretAssignment,readOwnerSecretJsonChanges,ownerSecretFrameBoundaries} from '../../lib/agent/codevalancheSecretLikeRedaction.ts'
let text='';for await(const chunk of process.stdin)text+=chunk
process.stdout.write(JSON.stringify(JSON.parse(text).map(({text,known=[]})=>({owner:redactSecretLikeJsonLines(text,{knownSecrets:known}),plain:redactSecretLikePlainText(text,{knownSecrets:known}),assignment:readOwnerSecretAssignment(text),changes:readOwnerSecretJsonChanges(text,known),boundaries:ownerSecretFrameBoundaries(text)}))))
