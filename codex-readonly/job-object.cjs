'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

function windowsJobs() {
    const koffi = require('koffi');
    const kernel = koffi.load('kernel32.dll');
    const limits = koffi.struct({
        BasicLimitInformation: koffi.struct({
            PerProcessUserTimeLimit: 'int64_t', PerJobUserTimeLimit: 'int64_t', LimitFlags: 'uint32_t',
            MinimumWorkingSetSize: 'size_t', MaximumWorkingSetSize: 'size_t', ActiveProcessLimit: 'uint32_t',
            Affinity: 'uintptr_t', PriorityClass: 'uint32_t', SchedulingClass: 'uint32_t',
        }),
        IoInfo: koffi.array('uint64_t', 6),
        ProcessMemoryLimit: 'size_t', JobMemoryLimit: 'size_t',
        PeakProcessMemoryUsed: 'size_t', PeakJobMemoryUsed: 'size_t',
    });
    const accounting = koffi.struct({
        TotalUserTime: 'int64_t', TotalKernelTime: 'int64_t',
        ThisPeriodTotalUserTime: 'int64_t', ThisPeriodTotalKernelTime: 'int64_t',
        TotalPageFaultCount: 'uint32_t', TotalProcesses: 'uint32_t',
        ActiveProcesses: 'uint32_t', TotalTerminatedProcesses: 'uint32_t',
    });
    const create = kernel.func('void * __stdcall CreateJobObjectW(void *, void *)');
    const open = kernel.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)');
    const assign = kernel.func('int __stdcall AssignProcessToJobObject(void *, void *)');
    const terminate = kernel.func('int __stdcall TerminateJobObject(void *, uint32_t)');
    const close = kernel.func('int __stdcall CloseHandle(void *)');
    const lastError = kernel.func('uint32_t __stdcall GetLastError()');
    const setLimits = kernel.func('__stdcall', 'SetInformationJobObject', 'int',
        ['void *', 'int', koffi.pointer(limits), 'uint32_t']);
    const query = kernel.func('__stdcall', 'QueryInformationJobObject', 'int',
        ['void *', 'int', koffi.out(koffi.pointer(accounting)), 'uint32_t', 'void *']);

    function check(result, operation) {
        if (!result) throw new Error(`${operation} 失败，Windows 错误码 ${lastError()}`);
        return result;
    }

    function attach(pid) {
        const job = check(create(null, null), 'CreateJobObjectW');
        try {
            // JobObjectExtendedLimitInformation，服务进程退出时由系统终止整个作业。
            const info = { BasicLimitInformation: { LimitFlags: 0x2000 } };
            check(setLimits(job, 9, info, koffi.sizeof(limits)), 'SetInformationJobObject');
            const processHandle = check(open(0x0100 | 0x0001, 0, pid), 'OpenProcess');
            try {
                check(assign(job, processHandle), 'AssignProcessToJobObject');
            } finally {
                close(processHandle);
            }
            return job;
        } catch (error) {
            close(job);
            throw error;
        }
    }

    function active(job) {
        const info = {};
        check(query(job, 1, info, koffi.sizeof(accounting), null), 'QueryInformationJobObject');
        return info.ActiveProcesses;
    }

    return { attach, active, close, terminate, check };
}

const api = process.platform === 'win32' ? windowsJobs() : null;

function attachJob(child) {
    if (!api || !child.pid) return null;
    let job;
    try {
        job = api.attach(child.pid);
    } catch (error) {
        child.kill('SIGKILL');
        throw error;
    }
    let terminated = false, failure, closing;
    function terminate() {
        if (terminated) return;
        terminated = true;
        try {
            api.check(api.terminate(job, 1), 'TerminateJobObject');
        } catch (error) {
            failure = error;
            api.close(job);
        }
    }
    async function drain() {
        terminate();
        if (failure) throw failure;
        try {
            const deadline = performance.now() + 4000;
            while (api.active(job)) {
                if (performance.now() >= deadline) throw new Error('Windows 作业中的进程未在时限内退出');
                await delay(10);
            }
        } finally {
            api.check(api.close(job), 'CloseHandle');
        }
    }
    // 主进程可以早于持有输出管道的后代退出。
    child.once('exit', terminate);
    return {
        terminate,
        close: () => closing ??= drain().catch(error => {
            error.code = 'JOB_CLEANUP_FAILED';
            throw error;
        }),
    };
}

function invocation(command, args, input = '') {
    if (!api) return { command, args, input };
    return { command: process.execPath, args: [path.join(__dirname, 'windows-launch.cjs'), command, ...args],
        input: JSON.stringify(input) };
}

module.exports = { attachJob, invocation };
