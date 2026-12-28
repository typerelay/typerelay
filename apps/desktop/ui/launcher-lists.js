export class LauncherLists {
	constructor(panel) {
		this.panel=panel;
		this.data={pins:[],lists:[]};
		this.tab=0;
		this.version=0;
		this.writeTask=Promise.resolve();
		this.tabs=document.querySelector('#list-tabs');
		this.name=document.querySelector('#list-name');
		this.strip=document.querySelector('#list-strip');
		this.left=document.querySelector('#list-left');
		this.right=document.querySelector('#list-right');
		for(const [button,direction] of [[this.left,-1],[this.right,1]]){
			button.onclick=()=>{
				if(button.getAttribute('aria-disabled')!=='true')this.tabs.scrollLeft+=direction*this.tabs.clientWidth*.8;
			};
		}
		this.tabs.onscroll=()=>this.updateArrows();
		this.strip.addEventListener('wheel',event=>{
			if(this.left.hidden||event.ctrlKey||event.metaKey||Math.abs(event.deltaY)<=Math.abs(event.deltaX))return;
			event.preventDefault();
			const unit=event.deltaMode===1?this.tabs.clientHeight:event.deltaMode===2?this.tabs.clientWidth:1;
			this.tabs.scrollLeft+=event.deltaY*unit;
		},{passive:false});
		new ResizeObserver(()=>this.layoutTabs()).observe(this.strip);
		this.tabs.onpointerdown=event=>this.startDrag(event);
		this.tabs.onclick=event=>{
			if(this.dragged&&event.detail)return;
			const button=event.target.closest('button');
			if(button)this.switchTo([...this.tabs.children].indexOf(button));
		};
		this.tabs.onkeydown=event=>{
			if(!['ArrowLeft','ArrowRight'].includes(event.key))return;
			event.preventDefault();
			const direction=event.key==='ArrowRight'?1:-1;
			if(event.altKey){
				this.move(this.tab-2,this.tab-2+direction);
				return;
			}
			this.cycle(direction);
			this.tabs.children[this.tab].focus();
		};
		document.querySelector('#new-list').onclick=()=>this.edit(-1);
		document.querySelector('#edit-list').onclick=()=>this.edit(this.tab-2);
		document.querySelector('#cancel-list').onclick=()=>this.finish(this.tab);
		document.querySelector('#list-editor').onsubmit=event=>{event.preventDefault();void this.save();};
		document.querySelector('#delete-list').onclick=()=>this.remove();
		this.name.oninput=()=>this.name.setCustomValidity('');
	}
	get members(){
		if(this.draft||!this.tab)return null;
		return this.tab===1?this.data.pins:this.data.lists[this.tab-2].members;
	}
	async load(){
		if(this.saving)return;
		const version=++this.version;
		try{
			const data=await this.panel.invoke('launcher_lists');
			if(version!==this.version)return;
			const before=this.members;
			const previous=this.ready&&this.pinned;
			this.data=data;
			this.ready=true;
			this.renderTabs(false);
			if(JSON.stringify(before)!==JSON.stringify(this.members)&&!document.querySelector('#search-view').hidden)await this.panel.search(++this.panel.sequence,true);
			if(!this.draft)this.panel.rows.forEach((row,i)=>{
				const key=JSON.stringify([row.library,row.id]);
				if(!previous||previous.has(key)!==this.pinned.has(key))this.row(this.panel.list.children[i],row);
			});
		}catch(error){if(version===this.version)await this.panel.notify(error,true);}
	}
	renderTabs(reveal=true){
		const {pins,lists}=this.data;
		this.pinned=new Set(pins.map(pair=>JSON.stringify(pair)));
		document.querySelector('#pin-count').textContent=pins.length;
		while(this.tabs.children.length>lists.length+2)this.tabs.lastElementChild.remove();
		lists.forEach(({name,members},i)=>{
			if(!this.tabs.children[i+2])this.tabs.append(document.querySelector('#list-tab').content.cloneNode(true));
			const button=this.tabs.children[i+2];
			button.querySelector('.tab-name').textContent=button.title=name;
			button.querySelector('.tab-count').textContent=members.length;
		});
		if(this.tab>=this.tabs.children.length)this.tab=0;
		for(const [i,button] of [...this.tabs.children].entries()){
			button.setAttribute('aria-selected',String(this.tab===i));
			button.tabIndex=this.tab===i?0:-1;
		}
		document.querySelector('#new-list').disabled=!this.ready;
		document.querySelector('#edit-list').hidden=this.tab<2;
		document.querySelector('#snippet-panel').setAttribute('aria-label',this.draft?'Choose snippets':this.tabs.children[this.tab].firstChild.textContent);
		this.layoutTabs(reveal);
	}
	layoutTabs(reveal=true){
		if(!this.strip.clientWidth)return;
		// Measure the whole strip so the arrows never create their own overflow.
		this.left.hidden=this.right.hidden=this.tabs.scrollWidth<=this.strip.clientWidth;
		if(reveal)this.tabs.children[this.tab].scrollIntoView({block:'nearest',inline:'nearest'});
		this.updateArrows();
	}
	updateArrows(){
		const {scrollLeft,scrollWidth,clientWidth}=this.tabs;
		// Keep focus at the edge so repeated Enter cannot fall through to snippet insertion.
		this.left.setAttribute('aria-disabled',String(scrollLeft<=0));
		this.right.setAttribute('aria-disabled',String(scrollLeft+clientWidth>=scrollWidth-1));
	}
	startDrag(event){
		if(event.button!==0||!event.isPrimary)return;
		this.dragged=false;
		const button=event.target.closest('button');
		const tabs=[...this.tabs.children].slice(2);
		const from=tabs.indexOf(button);
		if(from<0||tabs.length<2||this.saving)return;
		event.preventDefault();
		button.setPointerCapture(event.pointerId);
		let target,frame;
		const point=({clientX:x,clientY:y},scroll=true)=>{
			cancelAnimationFrame(frame);
			target?.removeAttribute('data-drop');
			target=null;
			const strip=this.strip.getBoundingClientRect();
			if(y<strip.top||y>strip.bottom||x<strip.left||x>strip.right)return;
			const {left,right}=this.tabs.getBoundingClientRect();
			const step=x<left+16?-6:x>right-16?6:0;
			const before=this.tabs.scrollLeft;
			if(scroll&&step)this.tabs.scrollLeft+=step;
			if(before!==this.tabs.scrollLeft)frame=requestAnimationFrame(()=>point({clientX:x,clientY:y}));
			const slot=Math.max(left,Math.min(x,right-1));
			target=tabs.find(tab=>tab.getBoundingClientRect().right>slot)||tabs.at(-1);
			if(target!==button)target.dataset.drop=tabs.indexOf(target)<from?'before':'after';
		};
		const finish=()=>{
			cancelAnimationFrame(frame);
			target?.removeAttribute('data-drop');
			button.classList.remove('dragging');
			button.onpointermove=button.onpointerup=button.onlostpointercapture=button.onpointercancel=null;
			window.removeEventListener('blur',abort);
			document.removeEventListener('keydown',cancel,true);
		};
		const abort=()=>{
			this.dragged=true;
			finish();
		};
		const cancel=e=>{
			if(e.key!=='Escape'&&!(e.altKey&&['ArrowLeft','ArrowRight'].includes(e.key)))return;
			e.preventDefault();
			e.stopPropagation();
			if(e.key==='Escape')abort();
		};
		document.addEventListener('keydown',cancel,true);
		window.addEventListener('blur',abort);
		button.onlostpointercapture=button.onpointercancel=abort;
		button.onpointermove=e=>{
			if(e.pointerId!==event.pointerId)return;
			if(!this.dragged&&Math.hypot(e.clientX-event.clientX,e.clientY-event.clientY)<5)return;
			this.dragged=true;
			button.classList.add('dragging');
			point(e);
		};
		button.onpointerup=e=>{
			if(e.pointerId!==event.pointerId)return;
			if(this.dragged)point(e,false);
			finish();
			if(target)this.move(from,tabs.indexOf(target));
		};
	}
	move(from,to){
		if(this.saving||this.draft||from===to||!this.data.lists[from]||!this.data.lists[to])return;
		this.writeTask=this.writeTask.then(async()=>{
			const lists=[...this.data.lists];
			lists.splice(to,0,...lists.splice(from,1));
			if(await this.write({...this.data,lists})){
				const moved=this.tabs.children[to+2];
				moved.scrollIntoView({block:'nearest',inline:'nearest'});
				if(this.tabs.contains(document.activeElement))this.tabs.children[this.tab].focus({preventScroll:true});
			}
		});
	}
	cycle(direction){
		const count=this.tabs.children.length;
		this.switchTo((this.tab+direction+count)%count);
	}
	switchTo(index){
		this.tab=index;
		this.renderTabs();
		this.panel.list.scrollTop=0;
		this.panel.index=0;
		this.panel.query.focus({preventScroll:true});
		void this.panel.search(++this.panel.sequence);
	}
	row(node,row){
		const pair=[row.library,row.id];
		const key=JSON.stringify(pair);
		const pin=node.querySelector('.result-pin');
		const member=node.querySelector('.result-member');
		const title=row.title||row.abbreviation||'Untitled snippet';
		pin.hidden=!!this.draft;
		member.hidden=!this.draft;
		if(this.draft){
			member.setAttribute('aria-label',title+' · '+row.library_name);
			member.checked=this.draft.members.has(key);
			member.disabled=!!this.saving;
			member.onchange=()=>{
				if(member.checked)this.draft.members.set(key,pair);
				else this.draft.members.delete(key);
				this.updateCount();
			};
			return;
		}
		const pinned=this.pinned?.has(key);
		pin.disabled=!this.ready||pin.hasAttribute('aria-busy');
		pin.setAttribute('aria-pressed',String(!!pinned));
		pin.title=pinned?'Unpin snippet':'Pin snippet';
		pin.setAttribute('aria-label',(pinned?'Unpin ':'Pin ')+title);
		pin.onclick=()=>{
			pin.disabled=true;
			pin.setAttribute('aria-busy','true');
			this.panel.focusResults();
			// Each write replaces the saved set, so build it after the previous write finishes.
			this.writeTask=this.writeTask.then(async()=>{
				const pins=this.data.pins.filter(item=>JSON.stringify(item)!==key);
				if(!pinned)pins.push(pair);
				const saved=await this.write({...this.data,pins},pin);
				pin.removeAttribute('aria-busy');
				const current=this.panel.nodes.get(node.dataset.key);
				if(current)this.row(current,current._row);
				if(!saved)return;
				if(this.tab===1&&!this.draft)void this.panel.search(++this.panel.sequence,true);
			});
			return this.writeTask;
		};
		if(this.panel.detail&&this.panel.sameSnippet(row,this.panel.detail.hit))this.panel.previewPin(pin);
	}
	edit(index){
		if(!this.ready||this.saving)return;
		const item=this.data.lists[index];
		this.draft={index,query:this.panel.query.value,members:new Map(item?.members.map(pair=>[JSON.stringify(pair),pair]))};
		this.name.value=item?.name||'';
		this.name.setCustomValidity('');
		document.querySelector('#save-list').textContent=item?'Save changes':'Create list';
		document.querySelector('#delete-list').hidden=!item;
		this.panel.query.value='';
		this.updateCount();
		this.editor(true);
		this.switchTo(this.tab);
		this.name.focus();
	}
	updateCount(){
		document.querySelector('#list-count').textContent=this.draft.members.size+' selected';
	}
	editor(visible){
		document.querySelector('#list-editor').hidden=!visible;
		document.querySelector('#list-actions').hidden=!visible;
		document.querySelector('#search-actions').hidden=visible;
		document.querySelector('#list-bar').hidden=visible;
		document.querySelector('#open-settings').hidden=visible;
		document.querySelector('#query-label').classList.toggle('visually-hidden',!visible);
		document.querySelector('#window-title').textContent=visible?(this.draft.index<0?'New list':'Edit list'):'TypeRelay';
		if(!visible)this.draft=null;
	}
	finish(tab){
		if(!this.draft||this.saving)return;
		this.panel.query.value=this.draft.query;
		this.editor(false);
		this.switchTo(tab);
	}
	async write(value,button){
		if(this.saving)return false;
		this.version++;
		this.setSaving(true);
		if(button)button.disabled=true;
		try{
			const saved=await this.panel.invoke('launcher_lists',{value});
			// Follow the list that is active when the write finishes, even if the user switched tabs.
			const selected=value.lists.indexOf(this.data.lists[this.tab-2]);
			if(selected>=0)this.tab=selected+2;
			this.data=saved;
			this.renderTabs(false);
			return true;
		}catch(error){
			await this.panel.notify(error,true);
			return false;
		}finally{
			this.setSaving(false);
			if(button)button.disabled=false;
		}
	}
	setSaving(saving){
		this.saving=saving;
		this.name.disabled=saving;
		if(this.draft)for(const member of this.panel.list.querySelectorAll('.result-member'))member.disabled=saving;
	}
	async save(){
		const draft=this.draft;
		const name=this.name.value.trim();
		const lists=[...this.data.lists];
		const lower=name.toLowerCase();
		if(!name||['all snippets','pinned'].includes(lower)||lists.some((item,i)=>i!==draft.index&&item.name.toLowerCase()===lower)){
			this.name.setCustomValidity(name?'Choose a different list name.':'Enter a list name.');
			this.name.reportValidity();
			return;
		}
		const index=draft.index<0?lists.length:draft.index;
		lists[index]={name,members:[...draft.members.values()]};
		if(await this.write({...this.data,lists},document.querySelector('#save-list'))&&draft===this.draft)this.finish(index+2);
	}
	async remove(){
		const draft=this.draft;
		const result=await Swal.fire({title:'Delete this list?',text:'Your snippets will stay in their libraries.',showCancelButton:true,confirmButtonText:'Delete list',reverseButtons:true,heightAuto:false});
		if(!result.isConfirmed||draft!==this.draft)return;
		const lists=this.data.lists.filter((item,i)=>i!==draft.index);
		if(await this.write({...this.data,lists},document.querySelector('#delete-list'))&&draft===this.draft)this.finish(0);
	}
}
