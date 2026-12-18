import {readFile} from "node:fs/promises"
import {homedir} from "node:os"
import {join} from "node:path"
import {resolveConfig} from "../dist/config.js"
import {importSocialMemory} from "../dist/memory-import.js"

async function run(){
 const args=process.argv.slice(2)
 if(args.some(arg=>!["--apply","--supplement"].includes(arg)))throw new Error("Invalid arguments")
 const home=process.env.OPENCLAW_STATE_DIR||join(homedir(),".openclaw")
 const cfg=JSON.parse(await readFile(join(home,"openclaw.json"),"utf8"))
 const raw=cfg.channels?.["telegram-userbot"]
 const workspaceDir=cfg.agents?.entries?.userbot?.workspace
 if(!raw?.enabled||!workspaceDir)throw new Error("Missing userbot configuration")
 const result=await importSocialMemory({
   config:resolveConfig(raw),accountId:"default",workspaceDir,
   databasePath:join(home,"agents","userbot","agent","openclaw-agent.sqlite"),
   days:30,retentionDays:raw.socialMemory?.retentionDays??180,apply:args.includes("--apply"),supplement:args.includes("--supplement")
 })
 console.log(JSON.stringify(result))
}
run().catch(()=>{
 console.error("Could not import social memory. Verify configuration, compiled plugin, local storage and read-only database access.")
 process.exitCode=1
})
