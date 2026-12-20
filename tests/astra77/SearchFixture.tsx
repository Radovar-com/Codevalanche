import { useCodevalancheStudioSidebarSearch } from '@/app/studio/_components/useCodevalancheStudioSidebarSearch'
export function SearchFixture({scope='A'}:{scope?:string}) {
 const result=useCodevalancheStudioSidebarSearch([scope,'other'],scope,true,'')
 return <div><button onClick={result.retrySearch}>Retry</button><output>{Object.values(result.crossWorkspaceConversations).flat().length}</output><span>{String(result.isSearchIncomplete)}</span></div>
}
