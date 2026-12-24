// Limits cached payload, not authoritative records. Oversized entries remain
// usable by the caller; eviction only makes a future read fetch them again.
export class BoundedCache extends Map {
  constructor({maxEntries,maxBytes=Infinity,measure=value=>JSON.stringify(value).length*2}){
    super();this.maxEntries=maxEntries;this.maxBytes=maxBytes;this.measure=measure;
    this.weights=new Map();this.bytes=0;
  }
  set(key,value){
    this.delete(key);
    const weight=this.maxBytes===Infinity?0:this.measure(value);
    if(!Number.isFinite(weight)||weight<0||weight>this.maxBytes)return this;
    super.set(key,value);this.weights.set(key,weight);this.bytes+=weight;
    while(this.size>this.maxEntries||this.bytes>this.maxBytes)this.delete(this.keys().next().value);
    return this;
  }
  touch(key){if(!super.has(key))return;const value=super.get(key);super.delete(key);super.set(key,value)}
  delete(key){this.bytes-=this.weights.get(key)||0;this.weights.delete(key);return super.delete(key)}
  clear(){super.clear();this.weights.clear();this.bytes=0}
}
