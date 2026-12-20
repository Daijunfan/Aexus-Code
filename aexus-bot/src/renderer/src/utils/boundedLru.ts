export class BoundedLru<K,V>{
  private readonly map=new Map<K,V>()
  constructor(private readonly capacity:number){}
  get(key:K):V|undefined{
    const value=this.map.get(key)
    if(value!==undefined){
      this.map.delete(key)
      this.map.set(key,value)
    }
    return value
  }
  set(key:K,value:V):void{
    if(this.map.has(key))this.map.delete(key)
    else if(this.map.size>=this.capacity){
      const oldest=this.map.keys().next().value
      if(oldest!==undefined)this.map.delete(oldest)
    }
    this.map.set(key,value)
  }
}
