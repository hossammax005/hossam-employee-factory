'use strict';
class EmployeeLifecycle {
  constructor({ adapterFactory, repository } = {}) {
    if (typeof adapterFactory !== 'function') throw new TypeError('adapterFactory is required.');
    this.adapterFactory = adapterFactory;
    this.repository = repository || null;
    this.instances = new Map();
  }

  async persistStatus(id, status, errorMessage) {
    if (!this.repository) return;
    await this.repository.withEmployeeLock(id, async () => {
      const employee = await this.repository.get(id);
      if (!employee) throw new Error('Employee not found: ' + id);
      employee.lifecycle = status;
      employee.updatedAt = new Date().toISOString();
      if (errorMessage) employee.lifecycleError = errorMessage;
      else delete employee.lifecycleError;
      await this.repository.save(employee);
    });
  }

  getStatus(id) {
    return this.instances.get(id)?.status || 'STOPPED';
  }

  // Lifecycle RUNNING means the adapter process started; it does not mean WhatsApp is CONNECTED.
  getConnectionState(id) {
    const adapter = this.instances.get(id)?.adapter;
    return adapter?.getConnectionState?.() || 'UNKNOWN';
  }

  async recoverInterrupted(employeeIds) {
    if (!this.repository) throw new Error('repository is required for lifecycle recovery.');

    let employees;
    if (employeeIds === undefined) {
      employees = await this.repository.listEmployees();
    } else {
      if (!Array.isArray(employeeIds)) throw new TypeError('employeeIds must be an array when provided.');
      const ids = [...new Set(employeeIds)];
      employees = await Promise.all(ids.map(async id => {
        const employee = await this.repository.get(id);
        if (!employee) throw new Error('Employee not found: ' + id);
        return employee;
      }));
    }

    const interrupted = [];
    for (const employee of employees) {
      if (['RUNNING', 'STARTING', 'STOPPING'].includes(employee.lifecycle)) {
        await this.persistStatus(employee.id, 'INTERRUPTED');
        this.instances.set(employee.id, { status: 'INTERRUPTED', adapter: null });
        interrupted.push(employee.id);
      } else if (employee.lifecycle) {
        this.instances.set(employee.id, { status: employee.lifecycle, adapter: null });
      }
    }
    return { interrupted, autoStarted: [] };
  }

  async start(employee) {
    if (!employee?.id) throw new TypeError('A valid employee record is required.');
    const id = employee.id;
    const current = this.instances.get(id);
    if (current?.status === 'RUNNING') return { status: 'RUNNING', alreadyRunning: true };
    if (['STARTING', 'STOPPING'].includes(current?.status)) throw new Error('Employee ' + id + ' is busy: ' + current.status);

    const instance = { status: 'STARTING', adapter: null };
    this.instances.set(id, instance);
    await this.persistStatus(id, 'STARTING');
    try {
      const adapter = await this.adapterFactory(employee);
      if (!adapter || typeof adapter.start !== 'function' || typeof adapter.stop !== 'function') {
        throw new TypeError('Runtime adapter must implement start() and stop().');
      }
      instance.adapter = adapter;
      await adapter.start();
      instance.status = 'RUNNING';
      await this.persistStatus(id, 'RUNNING');
      return { status: 'RUNNING', alreadyRunning: false };
    } catch (error) {
      instance.status = 'FAILED';
      instance.error = error.message;
      await this.persistStatus(id, 'FAILED', error.message).catch(() => {});
      throw error;
    }
  }

  async stop(id) {
    const instance = this.instances.get(id);
    if (!instance || instance.status === 'STOPPED') return { status: 'STOPPED', alreadyStopped: true };
    if (['STARTING', 'STOPPING'].includes(instance.status)) throw new Error('Employee ' + id + ' is busy: ' + instance.status);
    if (!instance.adapter) {
      instance.status = 'STOPPED';
      await this.persistStatus(id, 'STOPPED');
      return { status: 'STOPPED', alreadyStopped: false };
    }

    instance.status = 'STOPPING';
    await this.persistStatus(id, 'STOPPING');
    try {
      await instance.adapter.stop();
      this.instances.delete(id);
      await this.persistStatus(id, 'STOPPED');
      return { status: 'STOPPED', alreadyStopped: false };
    } catch (error) {
      instance.status = 'FAILED';
      instance.error = error.message;
      await this.persistStatus(id, 'FAILED', error.message).catch(() => {});
      throw error;
    }
  }
}
module.exports = { EmployeeLifecycle };
