%builtins output range_check

from starkware.cairo.common.math import assert_nn_le

func main{output_ptr: felt*, range_check_ptr}() {
    alloc_locals;
    local opening;
    local amount;
    local operation_high;
    local operation_low;
    %{ ids.opening = program_input["opening"] %}
    %{ ids.amount = program_input["amount"] %}
    %{ ids.operation_high = int(program_input["operation_high"], 16) %}
    %{ ids.operation_low = int(program_input["operation_low"], 16) %}
    assert_nn_le(amount, opening);
    assert [output_ptr] = operation_high;
    assert [output_ptr + 1] = operation_low;
    assert [output_ptr + 2] = opening;
    assert [output_ptr + 3] = amount;
    assert [output_ptr + 4] = opening - amount;
    let output_ptr = output_ptr + 5;
    return ();
}
