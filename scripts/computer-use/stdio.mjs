// Forward this test CLI's stdio only to the fixture that owns the host.
import {connect} from 'node:net'
const id=process.argv[2]
if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid fixture id')
const pipe=connect('\\\\.\\pipe\\cu-bench-'+id)
process.stdin.pipe(pipe).pipe(process.stdout)
pipe.on('close',()=>process.stdin.destroy())
