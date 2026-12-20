import {homedir} from 'node:os'
import {join} from 'node:path'
import {controlEndpoint} from '../../bin/platform.cjs'

// Runtime locations must not pull the command catalogue or Markdown stack into workers.
export const DEFAULT_APP_HOME=join(homedir(),'.aexus-bot')
export const APP_HOME=process.env.AEXUS_BOT_HOME||DEFAULT_APP_HOME
export const SOCKET_PATH=controlEndpoint(APP_HOME)
