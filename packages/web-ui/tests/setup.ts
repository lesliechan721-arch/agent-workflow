const dialog = HTMLDialogElement.prototype;

dialog.showModal ??= function showModal(this: HTMLDialogElement): void {
  this.setAttribute('open', '');
};

dialog.close ??= function close(this: HTMLDialogElement, returnValue?: string): void {
  if (!this.open) return;
  this.removeAttribute('open');
  if (returnValue !== undefined) this.returnValue = returnValue;

  // StrictMode reopens the dialog synchronously. Deliver the old close to the
  // new listeners after replay without leaving a timer behind at teardown.
  queueMicrotask(() => this.dispatchEvent(new Event('close')));
};
