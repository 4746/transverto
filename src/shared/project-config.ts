import {readJson} from 'fs-extra/esm'
import path from 'node:path'

import {CONFIG_DEFAULT, IConfig} from './config.js'
import {CTV_CONFIG_FILE_NAME} from './constants.js'
import {UTIL} from './util.js'

/**
 * Reads `.ctv.config.json` from the given project directory and merges it with the default configuration.
 */
export const readProjectConfig = async (cwd: string = process.cwd()): Promise<IConfig> => {
  const conf = await readJson(path.join(cwd, CTV_CONFIG_FILE_NAME))
  return UTIL.mergeDeep(CONFIG_DEFAULT, conf) as IConfig
}
