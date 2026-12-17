const require = globalThis.process.getBuiltinModule("node:module").createRequire(import.meta.url);
var Me=Object.create;var M=Object.defineProperty;var He=Object.getOwnPropertyDescriptor;var Ve=Object.getOwnPropertyNames;var Ke=Object.getPrototypeOf,Xe=Object.prototype.hasOwnProperty;var h=(e=>typeof require<"u"?require:typeof Proxy<"u"?new Proxy(e,{get:(n,t)=>(typeof require<"u"?require:n)[t]}):e)(function(e){if(typeof require<"u")return require.apply(this,arguments);throw Error('Dynamic require of "'+e+'" is not supported')});var f=(e,n)=>()=>{try{return n||e((n={exports:{}}).exports,n),n.exports}catch(t){throw n=0,t}};var Je=(e,n,t,r)=>{if(n&&typeof n=="object"||typeof n=="function")for(let o of Ve(n))!Xe.call(e,o)&&o!==t&&M(e,o,{get:()=>n[o],enumerable:!(r=He(n,o))||r.enumerable});return e};var Ye=(e,n,t)=>(t=e!=null?Me(Ke(e)):{},Je(n||!e||!e.__esModule?M(t,"default",{value:e,enumerable:!0}):t,e));var J=f((Yn,X)=>{X.exports=K;K.sync=Qe;var H=h("fs");function Ze(e,n){var t=n.pathExt!==void 0?n.pathExt:process.env.PATHEXT;if(!t||(t=t.split(";"),t.indexOf("")!==-1))return!0;for(var r=0;r<t.length;r++){var o=t[r].toLowerCase();if(o&&e.substr(-o.length).toLowerCase()===o)return!0}return!1}function V(e,n,t){return!e.isSymbolicLink()&&!e.isFile()?!1:Ze(n,t)}function K(e,n,t){H.stat(e,function(r,o){t(r,r?!1:V(o,e,n))})}function Qe(e,n){return V(H.statSync(e),e,n)}});var ne=f((Zn,ee)=>{ee.exports=Z;Z.sync=en;var Y=h("fs");function Z(e,n,t){Y.stat(e,function(r,o){t(r,r?!1:Q(o,n))})}function en(e,n){return Q(Y.statSync(e),n)}function Q(e,n){return e.isFile()&&nn(e,n)}function nn(e,n){var t=e.mode,r=e.uid,o=e.gid,s=n.uid!==void 0?n.uid:process.getuid&&process.getuid(),c=n.gid!==void 0?n.gid:process.getgid&&process.getgid(),u=parseInt("100",8),i=parseInt("010",8),a=parseInt("001",8),d=u|i,m=t&a||t&i&&o===c||t&u&&r===s||t&d&&s===0;return m}});var re=f((et,te)=>{var Qn=h("fs"),A;process.platform==="win32"||global.TESTING_WINDOWS?A=J():A=ne();te.exports=_;_.sync=tn;function _(e,n,t){if(typeof n=="function"&&(t=n,n={}),!t){if(typeof Promise!="function")throw new TypeError("callback not provided");return new Promise(function(r,o){_(e,n||{},function(s,c){s?o(s):r(c)})})}A(e,n||{},function(r,o){r&&(r.code==="EACCES"||n&&n.ignoreErrors)&&(r=null,o=!1),t(r,o)})}function tn(e,n){try{return A.sync(e,n||{})}catch(t){if(n&&n.ignoreErrors||t.code==="EACCES")return!1;throw t}}});var fe=f((nt,ue)=>{var x=process.platform==="win32"||process.env.OSTYPE==="cygwin"||process.env.OSTYPE==="msys",oe=h("path"),rn=x?";":":",se=re(),ce=e=>Object.assign(new Error(`not found: ${e}`),{code:"ENOENT"}),ie=(e,n)=>{let t=n.colon||rn,r=e.match(/\//)||x&&e.match(/\\/)?[""]:[...x?[process.cwd()]:[],...(n.path||process.env.PATH||"").split(t)],o=x?n.pathExt||process.env.PATHEXT||".EXE;.CMD;.BAT;.COM":"",s=x?o.split(t):[""];return x&&e.indexOf(".")!==-1&&s[0]!==""&&s.unshift(""),{pathEnv:r,pathExt:s,pathExtExe:o}},ae=(e,n,t)=>{typeof n=="function"&&(t=n,n={}),n||(n={});let{pathEnv:r,pathExt:o,pathExtExe:s}=ie(e,n),c=[],u=a=>new Promise((d,m)=>{if(a===r.length)return n.all&&c.length?d(c):m(ce(e));let p=r[a],O=/^".*"$/.test(p)?p.slice(1,-1):p,g=oe.join(O,e),j=!O&&/^\.[\\\/]/.test(e)?e.slice(0,2)+g:g;d(i(j,a,0))}),i=(a,d,m)=>new Promise((p,O)=>{if(m===o.length)return p(u(d+1));let g=o[m];se(a+g,{pathExt:s},(j,We)=>{if(!j&&We)if(n.all)c.push(a+g);else return p(a+g);return p(i(a,d,m+1))})});return t?u(0).then(a=>t(null,a),t):u(0)},on=(e,n)=>{n=n||{};let{pathEnv:t,pathExt:r,pathExtExe:o}=ie(e,n),s=[];for(let c=0;c<t.length;c++){let u=t[c],i=/^".*"$/.test(u)?u.slice(1,-1):u,a=oe.join(i,e),d=!i&&/^\.[\\\/]/.test(e)?e.slice(0,2)+a:a;for(let m=0;m<r.length;m++){let p=d+r[m];try{if(se.sync(p,{pathExt:o}))if(n.all)s.push(p);else return p}catch{}}}if(n.all&&s.length)return s;if(n.nothrow)return null;throw ce(e)};ue.exports=ae;ae.sync=on});var me=f((tt,R)=>{"use strict";var le=(e={})=>{let n=e.env||process.env;return(e.platform||process.platform)!=="win32"?"PATH":Object.keys(n).reverse().find(r=>r.toUpperCase()==="PATH")||"Path"};R.exports=le;R.exports.default=le});var Ee=f((rt,he)=>{"use strict";var pe=h("path"),sn=fe(),cn=me();function an(e){let n=Object.keys(e).find(t=>t.toUpperCase()==="PATHEXT");return n?e[n]:void 0}function de(e,n){let t=e.options.env||process.env,r=process.cwd(),o=e.options.cwd!=null,s=o&&process.chdir!==void 0&&!process.chdir.disabled;if(s)try{process.chdir(e.options.cwd)}catch{}let c;try{c=sn.sync(e.command,{path:t[cn({env:t})],pathExt:n?pe.delimiter:an(t)})}catch{}finally{s&&process.chdir(r)}return c&&(c=pe.resolve(o?e.options.cwd:"",c)),c}function un(e){return de(e)||de(e,!0)}he.exports=un});var xe=f((ot,N)=>{"use strict";var fn=/([()\][!^"`<>&|;, *?])/g,ln=/[\r\n]/;function P(e){if(ln.test(e))throw new TypeError("The command and its arguments cannot contain line breaks when executed through cmd.exe")}function k(e){return e.replace(/%/g,"%%cd:~,%")}function ge(e,n){let t='"',r=0;for(let o of e){if(o==="\\"){r+=1;continue}o==='"'?t+="\\".repeat(r*2)+n:t+="\\".repeat(r)+o,r=0}return`${t}${"\\".repeat(r*2)}"`}function mn(e){return P(e),`"${k(e)}"`}function pn(e){return e=`${e}`,P(e),e=ge(e,'\\"'),e=k(e.replace(fn,"^$1")),e}function dn(e){return P(e),`"${k(e)}"`}function hn(e){return e=`${e}`,P(e),k(ge(e,'""'))}N.exports.command=mn;N.exports.argument=pn;N.exports.batchCommand=dn;N.exports.batchArgument=hn});var ve=f((st,ye)=>{"use strict";ye.exports=/^#!(.*)/});var Oe=f((ct,we)=>{"use strict";var En=ve();we.exports=(e="")=>{let n=e.match(En);if(!n)return null;let[t,r]=n[0].replace(/#! ?/,"").split(" "),o=t.split("/").pop();return o==="env"?r:r?`${o} ${r}`:o}});var Te=f((it,Ne)=>{"use strict";var I=h("fs"),gn=Oe();function xn(e){let t=Buffer.alloc(150),r;try{r=I.openSync(e,"r"),I.readSync(r,t,0,150,0)}catch{}finally{if(r!==void 0)try{I.closeSync(r)}catch{}}return gn(t.toString())}Ne.exports=xn});var Pe=f((at,Ae)=>{"use strict";var Se=h("path"),L=Ee(),$=xe(),yn=Te(),vn=process.platform==="win32",wn=/\.(?:com|exe)$/i,be=/\.(?:bat|cmd)$/i,Ce=/[.\s]+$/;function On(e){e.file=L(e);let n=e.file&&yn(e.file);return n?(e.args.unshift(e.file),e.command=n,L(e)):e.file}function Nn(e,n){if(n)return be.test(n.replace(Ce,""));let t=e.command.replace(Ce,""),r=t!==e.command?L(Object.assign({},e,{command:t})):null;return be.test(r||t)}function Tn(e){if(!vn)return e;e.command=e.command.replace(/"/g,"");let n=On(e),t=!wn.test(n);if(e.options.forceShell||t){e.command=Se.normalize(e.command),Nn(e,n)?(e.command=$.batchCommand(n?Se.normalize(n):e.command),e.args=e.args.map(o=>$.batchArgument(o))):(e.command=$.command(e.command),e.args=e.args.map(o=>$.argument(o)));let r=[e.command].concat(e.args).join(" ");e.args=["/d","/e:on","/v:off","/s","/c",`"${r}"`],e.command=process.env.comspec||"cmd.exe",e.options.windowsVerbatimArguments=!0}return e}function Sn(e,n,t){n&&!Array.isArray(n)&&(t=n,n=null),n=n?n.slice(0):[],t=Object.assign({},t);let r={command:e,args:n,options:t,file:void 0,original:{command:e,args:n}};return t.shell?r:Tn(r)}Ae.exports=Sn});var qe=f((ut,$e)=>{"use strict";var U=process.platform==="win32";function D(e,n){return Object.assign(new Error(`${n} ${e.command} ENOENT`),{code:"ENOENT",errno:"ENOENT",syscall:`${n} ${e.command}`,path:e.command,spawnargs:e.args})}function bn(e,n){if(!U)return;let t=e.emit;e.emit=function(r,o){if(r==="exit"){let s=ke(o,n);if(s)return t.call(e,"error",s)}return t.apply(e,arguments)}}function ke(e,n){return U&&e===1&&!n.file?D(n.original,"spawn"):null}function Cn(e,n){return U&&e===1&&!n.file?D(n.original,"spawnSync"):null}$e.exports={hookChildProcess:bn,verifyENOENT:ke,verifyENOENTSync:Cn,notFoundError:D}});var Re=f((ft,y)=>{"use strict";var je=h("child_process"),G=Pe(),B=qe();function _e(e,n,t){let r=G(e,n,t),o=je.spawn(r.command,r.args,r.options);return B.hookChildProcess(o,r),o}function An(e,n,t){let r=G(e,n,t),o=je.spawnSync(r.command,r.args,r.options);return o.error=o.error||B.verifyENOENTSync(o.status,r),o}y.exports=_e;y.exports.spawn=_e;y.exports.sync=An;y.exports._parse=G;y.exports._enoent=B});var De=Ye(Re());import{spawn as Pn}from"node:child_process";import{normalize as kn}from"node:path";import{mkdirSync as Ge,readFileSync as jn,realpathSync as _n}from"node:fs";import{homedir as Rn}from"node:os";import{dirname as In,isAbsolute as Ln,join as Be,resolve as v,sep as Un}from"node:path";import{fileURLToPath as Dn}from"node:url";function $n(e){let n='"',t=0;for(let r of e){if(r==="\\"){t+=1;continue}n+=r==='"'?"\\".repeat(t*2)+'""':"\\".repeat(t)+r,t=0}return n+"\\".repeat(t*2)+'"'}function Ie(e){console.error("hooknostic mcp-launcher: cmd.exe, which runs "+e+", cannot pass an argument holding a line break; give the server multi-line text another way, such as a file it reads"),process.exitCode=1}function qn({cwd:e,command:n,args:t,env:r}){let o=r===void 0?{cwd:e,stdio:"inherit"}:{cwd:e,stdio:"inherit",env:r},s=t.some(i=>/[\r\n]/.test(i)),c;try{c=De.default._parse(n,t,o)}catch(i){if(process.platform==="win32"&&s)return Ie(n);throw i}if(process.platform==="win32"&&/\.(cmd|bat)$/i.test((c.file??"").replace(/[.\s]+$/,""))){if(s)return Ie(c.file);let i=['"'+kn(c.file)+'"',...t.map($n)].join(" ").replace(/%/g,"%%cd:~,%");c.args=["/d","/e:on","/v:off","/s","/c",'"'+i+'"']}let u=Pn(c.command,c.args,c.options);for(let i of["SIGINT","SIGTERM"])process.on(i,()=>u.kill(i));u.on("error",i=>{console.error(i.message),process.exitCode=1}),u.on("exit",(i,a)=>{a?(process.removeAllListeners(a),process.kill(process.pid,a)):process.exitCode=i??1})}var Gn="${PLUGIN_ROOT}",Bn="${PLUGIN_DATA}",Fn="../package",zn="combined-example",Wn="mcp-servers.json",Mn=!1,Fe=In(Dn(import.meta.url)),w=v(Fe,Fn);function E(e){console.error("hooknostic mcp-launcher: "+e),process.exit(1)}function Le(e){try{return _n.native(e)}catch{return v(e)}}function Hn(){let e=process.env.PLUGIN_ROOT,n=process.env.PLUGIN_DATA;if(!(!e||!n||!Ln(n)))return Le(e)===Le(w)?n:void 0}var ze=Hn(),b=ze??Be(Rn(),".hooknostic","plugin-data",zn);if(ze===void 0)try{Ge(b,{recursive:!0})}catch(e){E("could not create the plugin data directory "+b+": "+e.message)}var C=Be(Fe,Wn),S;try{S=JSON.parse(jn(C,"utf8"))}catch(e){E("could not read "+C+": "+e.message)}(S===null||typeof S!="object"||!Array.isArray(S.servers))&&E(C+" declares no servers array");var F=Number(process.argv[2]),l=Number.isInteger(F)?S.servers[F]:void 0;(l===null||typeof l!="object")&&E("no server at index "+JSON.stringify(process.argv[2])+" in "+C);typeof l.command!="string"&&E("server at index "+F+" in "+C+" declares no command");function z(e){let n=e.split(Gn).join(w).split(Bn).join(b);return Mn?n.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,(t,r,o)=>{let s=process.env[r];if(s!==void 0)return s;if(o!==void 0)return o;E("environment variable "+r+" is required by "+t)}):n}var T=l.cwd===void 0||l.cwd==="."?w:l.cwd.startsWith("./")?v(w,l.cwd):v(z(l.cwd)),Vn=l.command.startsWith("./")?v(w,l.command):l.command,Kn=(l.args??[]).map(z),q=Object.assign(Object.create(null),process.env);function W(e,n){if(process.platform==="win32"){let t=e.toUpperCase();for(let o of Object.keys(q))o.toUpperCase()===t&&delete q[o];let r=e.replace(/[a-z]+/g,o=>o.toUpperCase());Xn(r)&&(e=r)}q[e]=n}function Xn(e){return e==="NODE_V8_COVERAGE"?!!process.env.NODE_V8_COVERAGE:e==="NODE_OPTIONS"&&process.permission!==void 0}for(let[e,n]of Object.entries(l.env??{}))W(e,z(n));W("PLUGIN_ROOT",w);W("PLUGIN_DATA",b);var Ue=v(b);if(T===Ue||T.startsWith(Ue+Un))try{Ge(T,{recursive:!0})}catch(e){E("could not create the working directory "+T+": "+e.message)}qn({cwd:T,command:Vn,args:Kn,env:q});

/*!
Bundled package notices

cross-spawn@7.1.2
LICENSE
The MIT License (MIT)

Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>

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

isexe@2.0.0
which@2.0.2
LICENSE
The ISC License

Copyright (c) Isaac Z. Schlueter and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

path-key@3.1.1
shebang-regex@3.0.0
license
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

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
*/
