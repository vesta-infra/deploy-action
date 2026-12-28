import { run } from './deploy.js'
import * as actions from './actions.js'

await run(actions.readInputs(process.env), actions)
