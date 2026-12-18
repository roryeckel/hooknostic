const require = globalThis.process.getBuiltinModule("node:module").createRequire(import.meta.url);
var Q=Object.create;var P=Object.defineProperty;var Y=Object.getOwnPropertyDescriptor;var ee=Object.getOwnPropertyNames;var te=Object.getPrototypeOf,ne=Object.prototype.hasOwnProperty;var I=(e,t)=>()=>{try{return t||e((t={exports:{}}).exports,t),t.exports}catch(o){throw t=0,o}};var oe=(e,t,o,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let r of ee(t))!ne.call(e,r)&&r!==o&&P(e,r,{get:()=>t[r],enumerable:!(n=Y(t,r))||n.enumerable});return e};var re=(e,t,o)=>(o=e!=null?Q(te(e)):{},oe(t||!e||!e.__esModule?P(o,"default",{value:e,enumerable:!0}):o,e));var G=I((nt,k)=>{"use strict";k.exports=/^#!(.*)/});var q=I((ot,B)=>{"use strict";var xe=G();B.exports=(e="")=>{let t=e.match(xe);if(!t)return null;let[o,n]=t[0].replace(/#! ?/,"").split(" "),r=o.split("/").pop();return r==="env"?n:n?`${r} ${n}`:r}});import Se from"child_process";import Ae from"path";import b from"fs";import y from"path";import se from"url";function w(e={}){let{env:t=process.env,platform:o=process.platform}=e;return o!=="win32"?"PATH":Object.keys(t).reverse().find(n=>n.toUpperCase()==="PATH")||"Path"}var E=process.platform==="win32",ce=E?/[\\/]/:/\//,ie=".EXE;.CMD;.BAT;.COM";function ae(e){return e!=null&&typeof e=="object"&&typeof e.href=="string"&&typeof e.protocol=="string"}function ue(e){return ae(e.cwd)?e.cwd.protocol==="file:"?se.fileURLToPath(e.cwd.href):null:e.cwd??process.cwd()}function me(e,t,o){if(ce.test(e))return[""];let r=(o[w({env:o})]||process.env[w()]||"").split(y.delimiter);return E?[t,...r]:r}function le(e){let t=Object.keys(e).find(o=>o.toUpperCase()==="PATHEXT");return(t&&e[t]||process.env.PATHEXT||ie).split(y.delimiter)}function fe(e,t,o){return!E||o?[""]:y.basename(e).includes(".")&&t[0]!==""?["",...t]:t}function de(e,t,o){let n=b.statSync(e,{throwIfNoEntry:!1});if(!n||!n.isFile())return!1;if(!E)try{return b.accessSync(e,b.constants.X_OK),!0}catch{return!1}return o||t.some(r=>r===""||e.toLowerCase().endsWith(r.toLowerCase()))}function U(e,t){let o=ue(e.options);if(o==null)return;let n=e.options.env||process.env,r=le(n),c=fe(e.command,r,t);for(let i of me(e.command,o,n)){let a=y.resolve(o,i.replace(/^"(.*)"$/,"$1"),e.command),F=c.map(A=>a+A).find(A=>de(A,r,t));if(F)return F}}function v(e){return U(e)||U(e,!0)}var pe=/([()\][!^"`<>&|;, *?])/g;function L(e){return e.replace(/%/g,"%%cd:~,%")}function V(e,t){let o='"',n=0;for(let r of e){if(r==="\\"){n+=1;continue}r==='"'?o+="\\".repeat(n*2)+t:o+="\\".repeat(n)+r,n=0}return`${o}${"\\".repeat(n*2)}"`}function O(e){return`"${e}"`}function $(e){return e=`${e}`,e=V(e,'\\"'),e=e.replace(pe,"^$1"),e=L(e),e}function j(e){return e=`${e}`,e=V(e,'""'),e=L(e),e}var D=/[\r\n]/,ge=/"/,we=/[\^%]/,ye=/[.\s]$/;function f(e){return Object.assign(new TypeError(e),{code:"ERR_INVALID_ARG_VALUE"})}function N(e){if(D.test(e))throw f("The command cannot contain line breaks on Windows");if(ge.test(e))throw f("The command cannot contain double quotes on Windows, pass its path without quotes");if(we.test(e))throw f("The command and the file it resolves to cannot contain ^ or % on Windows");if(ye.test(e))throw f("The command cannot end with a dot or whitespace on Windows")}function W(e){if(D.test(`${e}`))throw f("Arguments cannot contain line breaks when executed through cmd.exe")}var z=re(q(),1);import R from"fs";function M(e){let o=Buffer.alloc(150),n,r=0;try{n=R.openSync(e,"r"),r=R.readSync(n,o,0,150,0)}catch{}finally{if(n!==void 0)try{R.closeSync(n)}catch{}}return(0,z.default)(o.subarray(0,r).toString())}var be=process.platform==="win32",ve=/\.(?:com|exe)$/i,Oe=/\.(?:bat|cmd)$/i;function Ne(e){e.commandFile=v(e),e.executableFile=e.commandFile;let t=e.commandFile&&M(e.commandFile);t&&(e.args.unshift(e.commandFile),e.command=t,e.executableFile=v(e))}function Re(e){return!!e&&Oe.test(e)}function Te(e){if(!be||(N(e.command),Ne(e),!e.commandFile))return e;[e.command,e.commandFile,e.executableFile].filter(Boolean).forEach(o=>N(o));let t=!ve.test(e.executableFile);if(e.options.forceShell||t){e.command=Ae.normalize(e.command),e.args.forEach(n=>W(n)),Re(e.executableFile)?(e.command=O(e.executableFile),e.args=e.args.map(n=>j(n))):(e.command=O(e.command),e.args=e.args.map(n=>$(n)));let o=[e.command].concat(e.args).join(" ");e.args=["/d","/q","/e:on","/v:off","/s","/c",`"${o}"`],e.command=process.env.comspec||"cmd.exe",e.options.windowsVerbatimArguments=!0}return e}function K(e,t,o){t&&!Array.isArray(t)&&(o=t,t=null),t=t?t.slice(0):[],o=Object.assign({},o);let n={command:e,args:t,options:o,commandFile:void 0,executableFile:void 0,original:{command:e,args:t}};return o.shell?n:Te(n)}function H(e,t,o){let n=K(e,t,o);return Se.spawn(n.command,n.args,n.options)}import{mkdirSync as Z,readFileSync as Ie,realpathSync as Ue}from"node:fs";import{dirname as Le,isAbsolute as Ve,join as $e,resolve as u,sep as je}from"node:path";import{fileURLToPath as De}from"node:url";function Ce(e){console.error("hooknostic mcp-launcher: "+e),process.exitCode=1}function _e(e){return String(e&&e.message!==void 0?e.message:e).split(`
`)[0]}function Fe(e,t,o){let n=e&&e.code,r=_e(e);if(n==="ERR_INVALID_ARG_VALUE"&&/^Arguments cannot contain line breaks/.test(r))return"cmd.exe, which runs "+t+", cannot pass an argument holding a line break; give the server multi-line text another way, such as a file it reads";if(n==="ERR_INVALID_ARG_VALUE"&&/^The command\b/.test(r))return"cross-spawn will not run the server's command "+JSON.stringify(t)+" on Windows: "+r+". cmd.exe could not run it as written: declare the command as the plain path of the program, with no quotes, ^ or % in it and no dot or space at its end";if((n==="EACCES"||n==="EPERM"||n==="UNKNOWN")&&e.syscall==="stat")return"could not look up the server's command "+JSON.stringify(t)+": "+r+". cross-spawn cannot read a Windows App Execution Alias, such as python3 or winget in WindowsApps (cross-spawn pull request #217), nor a file or PATH entry this user may not read. Declare the command as the path of the real program instead, such as a virtual environment's Scripts\\python.exe, or check that this user may read the file the error names"}function Pe({cwd:e,command:t,args:o,env:n}){let r=n===void 0?{cwd:e,stdio:"inherit"}:{cwd:e,stdio:"inherit",env:n},c;try{c=H(t,o,r)}catch(i){let a=process.platform==="win32"?Fe(i,t,o):void 0;if(a!==void 0)return Ce(a);throw i}for(let i of["SIGINT","SIGTERM"])process.on(i,()=>c.kill(i));c.on("error",i=>{console.error(i.message),process.exitCode=1}),c.on("exit",(i,a)=>{a?(process.removeAllListeners(a),process.kill(process.pid,a)):process.exitCode=i??1})}var We="${PLUGIN_ROOT}",ke="${PLUGIN_DATA}",Ge="../../..";var Be="mcp-servers.json",qe=!0,S=Le(De(import.meta.url)),l=u(S,Ge);function m(e){console.error("hooknostic mcp-launcher: "+e),process.exit(1)}function J(e){try{return Ue.native(e)}catch{return u(e)}}function ze(){let e=process.env.PLUGIN_ROOT,t=process.env.PLUGIN_DATA;if(!(!e||!t||!Ve(t)))return J(e)===J(l)?t:void 0}var wt=ze(),h=u(S,"../../data");try{Z(h,{recursive:!0})}catch(e){m("could not create the plugin data directory "+h+": "+e.message)}var g=$e(S,Be),p;try{p=JSON.parse(Ie(g,"utf8"))}catch(e){m("could not read "+g+": "+e.message)}(p===null||typeof p!="object"||!Array.isArray(p.servers))&&m(g+" declares no servers array");var T=Number(process.argv[2]),s=Number.isInteger(T)?p.servers[T]:void 0;(s===null||typeof s!="object")&&m("no server at index "+JSON.stringify(process.argv[2])+" in "+g);typeof s.command!="string"&&m("server at index "+T+" in "+g+" declares no command");function C(e){let t=e.split(We).join(l).split(ke).join(h);return qe?t.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,(o,n,r)=>{let c=process.env[n];if(c!==void 0)return c;if(r!==void 0)return r;m("environment variable "+n+" is required by "+o)}):t}var d=s.cwd===void 0||s.cwd==="."?l:s.cwd.startsWith("./")?u(l,s.cwd):u(C(s.cwd)),Me=s.command.startsWith("./")?u(l,s.command):s.command,Ke=(s.args??[]).map(C),x=Object.assign(Object.create(null),process.env);function _(e,t){if(process.platform==="win32"){let o=e.toUpperCase();for(let r of Object.keys(x))r.toUpperCase()===o&&delete x[r];let n=e.replace(/[a-z]+/g,r=>r.toUpperCase());He(n)&&(e=n)}x[e]=t}function He(e){return e==="NODE_V8_COVERAGE"?!!process.env.NODE_V8_COVERAGE:e==="NODE_OPTIONS"&&process.permission!==void 0}for(let[e,t]of Object.entries(s.env??{}))_(e,C(t));_("PLUGIN_ROOT",l);_("PLUGIN_DATA",h);var X=u(h);if(d===X||d.startsWith(X+je))try{Z(d,{recursive:!0})}catch(e){m("could not create the working directory "+d+": "+e.message)}Pe({cwd:d,command:Me,args:Ke,env:x});

/*!
Bundled package notices

cross-spawn@8.0.0
LICENSE
The MIT License (MIT)

Copyright (c) 2018-2026 Made With MOXY Lda <hello@moxy.studio>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

---

hooknostic@0.15.0
LICENSE
Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

---

path-key@4.0.0
license
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

shebang-command@2.0.0
license
MIT License

Copyright (c) Kevin Mårtensson <kevinmartensson@gmail.com> (github.com/kevva)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

shebang-regex@3.0.0
license
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
