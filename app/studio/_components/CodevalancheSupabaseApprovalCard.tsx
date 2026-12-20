"use client"
import { ConnectedServiceApprovalCard } from "./ConnectedServiceChat"
export function CodevalancheSupabaseApprovalCard({project,query,masked,pending,onConfirm,onDeny}:{project:string;query:string;masked?:boolean;pending:boolean;onConfirm:()=>void;onDeny:()=>void}) {
 return <div data-testid="supabase-approval"><ConnectedServiceApprovalCard service="supabase" target={project} detail={query} masked={masked} pending={pending} onOnce={onConfirm} onDeny={onDeny}/></div>
}
