import {watch} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {dirname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const WAIT=200,RETRY=1000;

// Calls refresh now and after every change of the file, one call at a time, until the signal aborts.
// Two watchers are needed. macOS reports a write to an open file only to a watcher of the file itself, and
// a file that is replaced or removed takes that watcher with it, which only one of the directory notices.
// A build can also remove and create the directory. So each pass renews the watcher of whatever is another
// entry than before, and while one is missing there is a pass every RETRY.
// Event names are not compared, because their case and accents can differ from the path: the file's own
// number, size and time say whether it changed. Writes within WAIT are one refresh, and a log that is
// written without a pause is still refreshed every WAIT.
export async function watchFile(path,refresh,signal){
  let changed=true,wake=()=>{},seen=null;
  const notice=()=>{changed=true;wake();};
  const directory={path:dirname(path)},file={path};
  const look=async target=>{
    const entry=await lstat(target.path,{bigint:true}).catch(()=>undefined);
    // A number can be given out again at once, the time of birth is then another one.
    const id=entry&&`${entry.ino}:${entry.birthtimeNs}`;
    if(target.watcher&&id===target.id)return entry;
    target.watcher?.close();
    target.watcher=undefined;target.id=id;
    if(entry)try{
      const watcher=watch(target.path,notice);
      // Windows reports a removed directory this way.
      watcher.on('error',()=>{watcher.close();if(target.watcher===watcher)target.watcher=undefined;notice();});
      target.watcher=watcher;
      changed=true;   // Look once more, for a write before this watcher was there.
    }catch{/* Gone again, or no watcher left to give: the next pass tries again. */}
    return entry;
  };
  signal.addEventListener('abort',notice);
  try{
    while(!signal.aborted){
      if(!changed){
        let retry;
        await new Promise(resolve=>{
          wake=resolve;
          if(!directory.watcher||!file.watcher)retry=setTimeout(resolve,RETRY);
        });
        clearTimeout(retry);
        changed=true;
        await delay(WAIT,undefined,{signal}).catch(()=>{});
        continue;
      }
      changed=false;
      await look(directory);
      const entry=await look(file);
      const current=entry&&`${entry.ino}:${entry.size}:${entry.mtimeNs}`;
      if(current!==seen){seen=current;await refresh();}
    }
  }finally{directory.watcher?.close();file.watcher?.close();}
}
