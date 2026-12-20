import type {StoredSession,TeamSettings} from './types'
import type {ConversationWorkspace} from './conversation-workspaces'

export type ProfileMembership={conversation:string;id:string;kind:'group'|'channel';name:string;role:import('./conversation-controls').ConversationRole|'administrator'|'reader';muted:boolean;workspace:ConversationWorkspace|null;workspaceError?:string;canOpenWorkspace:boolean}
/** An authorized projection; it contains no credentials, private messages or execution handles. */
export type EmployeeProfileData={
 employee:Pick<StoredSession,'id'|'title'|'avatar'|'color'|'accessory'|'role'|'engine'|'model'|'managementRole'|'kind'|'createdAt'|'clonedFrom'|'clonedContext'>
 workspace:{mode:TeamSettings['mode'];workspacesRoot:string|null;cwd:string;location:'core'|'remote';host:string|null}
 memberships:ProfileMembership[]
 canEditProfile:boolean
}
