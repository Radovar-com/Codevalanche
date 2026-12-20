// Developer-only process-fixture suite. All profiles and runtimes are explicit.
import { suites, withProcessFixtures } from './process-fixtures.mjs'

withProcessFixtures({ metadata: true }, test => {
  test(['--lib', 'fn2_adapter::tests'])
  test(suites(['actors_controls', 'actors_custody', 'actors_process', 'actors_protocol',
    'actors_parked', 'actors_mcp', 'actors_sink']))
})
