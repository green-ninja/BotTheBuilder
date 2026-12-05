"""The shape of a pipeline: its stages, and where a ticket goes from a stage that is satisfied or is not.

The same rules as public/pipeline.js, in Python.
"""

from . import config


def stages_of(steps):
    """The stages of a pipeline, in order: for each the indexes of its steps. A step marked "parallel" runs side by side with the one before it. The same rules as public/pipeline.js."""
    stages = []
    for index, step in enumerate(steps):
        if index > 0 and step.get("parallel") is True:
            stages[-1].append(index)
        else:
            stages.append([index])
    return stages


def stage_of(steps, index):
    """The number of the stage that holds step `index`, or -1."""
    for number, stage in enumerate(stages_of(steps)):
        if index in stage:
            return number
    return -1


def automatic_back(steps, number):
    """The stage a ticket returns to when stage `number` is not satisfied and the pipeline does not say where, or -1 (automaticBack in public/pipeline.js)."""
    stages = stages_of(steps)
    kinds = lambda stage: [steps[index]["kind"] for index in stage]  # noqa: E731
    checks = any(kind in config.CHECK_KINDS for kind in kinds(stages[number]))

    def earlier(wanted):
        for i in range(number - 1, -1, -1):
            if any(wanted(kind) for kind in kinds(stages[i])):
                return i
        return -1

    if checks or len(stages[number]) > 1:
        code = earlier(lambda kind: kind == "code")
        if code >= 0 or checks:
            return code
    return earlier(lambda kind: kind not in config.CHECK_KINDS)


def stage_exits(steps, number):
    """Where a ticket goes from stage `number`: (the stage it moves on to when satisfied, or "end"; the stage it goes to when not satisfied, or -1)."""
    stages = stages_of(steps)
    head = steps[stages[number][0]]
    done, back = head.get("on_done"), head.get("on_send_back")
    chosen_done = "end" if done == "end" else stage_of(steps, done) if isinstance(done, int) and not isinstance(done, bool) else -1
    chosen_back = stage_of(steps, back) if isinstance(back, int) and not isinstance(back, bool) else -1
    if chosen_done != "end" and chosen_done <= number:
        chosen_done = number + 1 if number + 1 < len(stages) else "end"
    if chosen_back < 0 or chosen_back == number:
        chosen_back = automatic_back(steps, number)
    return chosen_done, chosen_back


def send_back_target(steps, index):
    """The step (the first of its stage) a ticket goes to when step `index` is not satisfied, or -1. The same rule as sendBackTarget in public/pipeline.js."""
    number = stage_of(steps, index)
    if number < 0:
        return -1
    back = stage_exits(steps, number)[1]
    return -1 if back < 0 else stages_of(steps)[back][0]
